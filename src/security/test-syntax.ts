import { createRequire } from 'node:module';
import type TS from 'typescript';
import { executableCode } from './anti-alibi.ts';

const load = createRequire(import.meta.url);
const SCRIPT = /\.[cm]?[jt]sx?$/;
const RUNNER = /^(?:test|it|describe|suite)$/;
const SWITCH = /^(?:skip|todo|only)$/;
const ASSERTION = /^(?:assert|expect)/;

/** The same counts for a language without a syntax tree here. A line that only imports an assertion does not count. */
function countInText(code: string): { disabled: number; assertions: number } {
  const count = (pattern: RegExp) => (code.match(pattern) ?? []).length;
  return { disabled: count(/@(?:pytest\.mark\.|unittest\.)?skip\b|#\[ignore\b|@(?:Disabled|Ignore)\b/g),
    assertions: count(/^(?!\s*(?:import|from|use|using|require|include)\b).*\b(?:assert|expect)/gm) };
}

/**
 * Counts the assertion calls, and the places that switch a test off, or every other test with `only`, whatever the machine.
 * A condition such as `skip: process.platform === 'win32'` is ordinary and does not count, so a condition that is always true
 * stays unseen. It reads the test call itself and does not follow a variable or a function declared elsewhere.
 */
export function readTest(file: string, text: string): { disabled: number; assertions: number } {
  if (!SCRIPT.test(file)) return countInText(executableCode(file, text));
  const ts: typeof TS = load('typescript');
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
  /** Names of the context that a runner passes to a test body, such as `t`. */
  const contexts = new Set<string>();

  const bare = (node: TS.Expression): TS.Expression => ts.isParenthesizedExpression(node) || ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node) ? bare(node.expression) : node;
  const literal = (value: TS.Expression) => {
    const node = bare(value);
    return ts.isStringLiteralLike(node) ? node.text : undefined;
  };
  const key = (name: TS.PropertyName) => ts.isComputedPropertyName(name) ? literal(name.expression) : ts.isBigIntLiteral(name) ? undefined : name.text;
  const isMember = (node: TS.Node) => ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);
  const memberName = (node: TS.PropertyAccessExpression | TS.ElementAccessExpression) =>
    ts.isPropertyAccessExpression(node) ? node.name.text : literal(node.argumentExpression);
  const isAssertion = (callee: TS.Expression): boolean => {
    const node = bare(callee);
    if (ts.isIdentifier(node)) return ASSERTION.test(node.text);
    return isMember(node) && ASSERTION.test(memberName(node) ?? '') || (isMember(node) || ts.isCallExpression(node)) && isAssertion(node.expression);
  };
  const fromRunner = (value: TS.Expression): boolean => {
    const node = bare(value);
    if (ts.isIdentifier(node)) return RUNNER.test(node.text) || contexts.has(node.text);
    // `t.assert` and `t.mock` take ordinary data.
    return isMember(node) && !/^(?:assert|mock)$/.test(memberName(node) ?? '') && fromRunner(node.expression);
  };
  const isSwitch = (node: TS.Node) => isMember(node) && SWITCH.test(memberName(node) ?? '') && fromRunner(node.expression);
  const contextOf = (argument: TS.Expression) => {
    const node = bare(argument);
    return ts.isArrowFunction(node) || ts.isFunctionExpression(node) ? node.parameters[0]?.name : undefined;
  };

  const conditional = (node: TS.Node): boolean => ts.isIdentifier(node) ? !/^(?:Boolean|Number|String|undefined|NaN)$/.test(node.text) :
    ts.forEachChild(node, child => conditional(child) || undefined) ?? false;
  const isNot = (node: TS.Expression) => ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken;
  /** The value is the same on every machine and is not a plain way to write false. */
  const alwaysOn = (value: TS.Expression): boolean => {
    const node = bare(value);
    if (conditional(node)) return false;
    return isNot(node) ? !alwaysOn((node as TS.PrefixUnaryExpression).operand) : !/^(?:false|null|undefined|0|''|""|void 0)$/.test(node.getText(source));
  };
  const isBoolean = (value: TS.Expression) => bare(value).kind === ts.SyntaxKind.TrueKeyword || isNot(bare(value));

  let count = 0;
  let assertions = 0;
  /** Object literals that a runner receives directly. */
  const options = new Set<TS.Node>();
  const visit = (node: TS.Node): void => {
    if (isSwitch(node)) count++;
    if (ts.isCallExpression(node) && isAssertion(node.expression)) assertions++;
    if (ts.isCallExpression(node) && fromRunner(node.expression)) for (const argument of node.arguments) {
      options.add(bare(argument));
      const context = contextOf(argument);
      if (context && ts.isIdentifier(context)) contexts.add(context.text);
      if (context && ts.isObjectBindingPattern(context)) count += context.elements.filter(({ propertyName, name }) =>
        SWITCH.test((propertyName ? key(propertyName) : ts.isIdentifier(name) ? name.text : undefined) ?? '')).length;
    }
    if (ts.isObjectLiteralExpression(node)) for (const property of node.properties) {
      if (!property.name || !SWITCH.test(key(property.name) ?? '')) continue;
      const direct = options.has(node);
      if (ts.isShorthandPropertyAssignment(property)) count += Number(direct);
      // Options can be stored first and passed later. There, only a boolean is clearly a switch and not ordinary data.
      if (ts.isPropertyAssignment(property) && alwaysOn(property.initializer) && (direct || isBoolean(property.initializer))) count++;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { disabled: count, assertions };
}
