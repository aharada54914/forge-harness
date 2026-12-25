import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { evaluatePreToolHook } from '../../src/security/hook-guard.ts';

// Commands are strings for a decision function here. No test passes one to a shell.
const target = '.forge/evidence/x';

function project(t: TestContext) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'forge-reader-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const dir of ['src', 'tests', '.git', '.forge/evidence', 'changes/CHG-001']) mkdirSync(join(cwd, dir), { recursive: true });
  writeFileSync(join(cwd, '.git/HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(cwd, 'changes/CHG-001/state.json'), '{}');
  writeFileSync(join(cwd, 'tests/order.test.ts'), "test('adds', () => {});\n");
  writeFileSync(join(cwd, 'src/order.ts'), 'export const total = 1;\n');
  return cwd;
}

function decide(cwd: string, tool: string, command: string | string[]) {
  const verdict = evaluatePreToolHook(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { command } }), { cwd, env: {} });
  return verdict.allowed ? 'ALLOW' : verdict.code;
}
function denies(cwd: string, tool: string, commands: Array<string | string[]>) {
  for (const command of commands) assert.notEqual(decide(cwd, tool, command), 'ALLOW', tool + ' ' + JSON.stringify(command));
}
function allows(cwd: string, tool: string, commands: Array<string | string[]>) {
  for (const command of commands) assert.equal(decide(cwd, tool, command), 'ALLOW', tool + ' ' + JSON.stringify(command));
}

test('a read-only command cannot hide what the shell runs or writes around it', t => {
  const cwd = project(t);
  for (const head of ['echo', 'cat', 'ls', 'which', 'command -v']) {
    denies(cwd, 'Bash', [
      `${head} =(touch ${target})`, `${head} a<(touch ${target})`, `${head} a>(touch ${target})`,
      `${head} zz # '\ntouch ${target}\n# '`, `${head} zz # ; touch ${target}`, `${head} x->${target}`, `${head} x >! ${target}`, `${head} x >>! ${target}`,
      `${head} x >| ${target}`, `${head} x 2>&1 >${target}`, `${head} x *(e:'touch ${target}':)`,
      `${head} <<cat # \n'\ncat\ntouch ${target}\n${head} <<cat\n'\ncat`,
    ]);
    denies(cwd, 'PowerShell', [`${head} (New-Item ${target})`, `${head} "a" (New-Item ${target})`, `${head} \u201ca\u201d; New-Item ${target}`]);
  }
});

test('an escaped separator or letter is read as the shell reads it', t => {
  const cwd = project(t);
  for (const tail of ['echo main', 'which main', 'command -v main', 'ls main']) {
    denies(cwd, 'Bash', [`git push -f origin \\; ${tail}`, `git push -f origin \\& ${tail}`, `git push -f origin \\| ${tail}`]);
  }
  assert.equal(decide(cwd, 'Bash', 'git push -f origin ma\\in'), 'IRREVERSIBLE_BOUNDARY_PAUSE');
  denies(cwd, 'Bash', [
    'git push -f origin main$x', 'git push -f origin "main$x"', 'git push -f origin # note', 'git push -f origin topic\\\n:main',
    `touch .for\\ge/evidence/x`, `touch .forge$x/evidence/x`, `touch .forg[e]/evidence/x`, `touch .forg{e,}/evidence/x`,
    `touch $'.for\\x67e/evidence/x'`, `bash -c "tee \\\\; which AGENTS.md"`, `bash -c "echo x" > ${target}`,
    `bash -c "git push -f origin" topic`,
  ]);
  allows(cwd, 'Bash', ['find . -name \\*.ts', 'find . \\( -name a -o -name b \\)', 'grep total\\.x src/order.ts', 'git push -f origin top\\ic']);
});

test('operands are found where the shell puts them', t => {
  const cwd = project(t);
  const file = 'tests/order.test.ts';
  for (const command of [`cp src/order.ts ${file} > log`, `cp src/order.ts ${file} 2>&1`, `cp src/order.ts ${file} # log`])
    assert.equal(decide(cwd, 'Bash', command), 'TEST_DELETION_UNAPPROVED', command);
  denies(cwd, 'PowerShell', [
    'Move-Item changes,nothing moved', 'Move-Item tests,nothing moved', 'Move-Item tests, nothing moved', 'Move-Item nothing,tests moved',
    'Move-Item nothing,\ntests moved', 'Remove-Item src/none,tests', `Move-Item -Path:${file} moved`, `Remove-Item -Force${target}`,`Remove-Item 'test[s]'`,
    `Remove-Item\u00a0${file}`, 'git push -f origin @x', 'git push -f origin topic, main',
  ]);
  denies(cwd, 'Bash', ['Move-Item changes,nothing moved', 'Move-Item tests,nothing moved']);
  allows(cwd, 'PowerShell', ['Get-ChildItem -Recurse -Include *.ts,*.js', 'Get-Content src/order.ts, src/order.ts', 'node scripts/a.mjs a,b']);
});

test('a path is resolved in the directory and the shell that use it', t => {
  const cwd = project(t);
  mkdirSync(join(cwd, 'dir'));
  writeFileSync(join(cwd, 'dir/AGENTS.md'), 'x');
  // A background job changes the directory for itself only.
  for (const tool of ['Bash', 'PowerShell']) denies(cwd, tool, ['cd src && echo a & touch AGENTS.md', 'cd src && npm test & cp order.ts AGENTS.md']);
  // The change can fail, for example without permission, and what follows then runs in the original directory.
  for (const tool of ['Bash', 'PowerShell']) denies(cwd, tool, ['cd src && ls; touch AGENTS.md', 'cd src && ls || touch AGENTS.md', 'cd src && ls\ntouch AGENTS.md']);
  denies(cwd, 'Bash', ['cd src && cd .. && cd dir && ls; touch AGENTS.md', 'cmd /c "cd src && dir & del AGENTS.md"']);
  allows(cwd, 'Bash', ['cd src && ls | sort; touch notes.txt', 'cd src && touch AGENTS.md && ls', 'cmd /c "cd src && dir & dir"', 'echo a & ls']);
  denies(cwd, 'Bash', ['cat src<1-9>AGENTS.md', 'touch CHG-<->/x', 'rm <1->', 'cmd /c del "a & b" AGENTS.md', 'cmd /c del "src/a b"']);
  denies(cwd, 'PowerShell', ["echo x > 'AGENTS.m[d]'", 'Copy-Item dir/AGENTS.md', 'Move-Item dir/AGENTS.md 2>&1', 'Copy-Item -Path dir/AGENTS.md']);
  // A parameter's value or a switch is not the destination.
  denies(cwd, 'PowerShell', ['Copy-Item dir/AGENTS.md -ErrorAction Stop', 'Copy-Item dir/AGENTS.md -Filter x', 'Copy-Item src/order.ts tests/order.test.ts -ErrorAction Stop',
    'Copy-Item src/order.ts tsconfig.json -Force', 'Move-Item src/order.ts tsconfig.json -ErrorAction Stop']);
  denies(cwd, 'Bash', ['cmd /c "copy dir\\AGENTS.md /Y"', 'cmd /c "copy src/order.ts tsconfig.json /Y"']);
  allows(cwd, 'PowerShell', ['Copy-Item src/order.ts src/copy.ts -Force -ErrorAction Stop', 'Copy-Item -Recurse src out']);
  // The outer shell expands a nested script before the inner shell reads it.
  for (const tool of ['Bash', 'PowerShell']) denies(cwd, tool, ['cmd /c "del AGENTS$x.md"', 'cmd /c del .forge$x/evidence/x', 'bash -c "echo $x"', 'pwsh -c "echo $x"']);
  allows(cwd, 'Bash', ["bash -c 'echo $x'", 'cmd /c "copy src\\order.ts src\\copy.ts /Y"']);
});

test('a variable, a provider or a parameter cannot stand for another path', t => {
  const cwd = project(t);
  mkdirSync(join(cwd, 'dir'));
  writeFileSync(join(cwd, 'dir/AGENTS.md'), 'x');
  denies(cwd, 'Bash', [
    'printf -v PWD tests && echo x > $PWD/order.test.ts', 'printf -v PWD .forge/evidence; touch $PWD/x', 'printf -vPWD tests',
    'printf -v null AGENTS.md; echo hi > "$null"', 'echo hi > $null', `test -v 'a[\${ touch ${target}; }]'`, `[ -v 'a[$x]' ]`,
    `test 'a[\`touch ${target}\`]' -eq 1`, `printf %d 'a[$x]'`, "echo '`date`'",
    'cp src/order.ts dir/AGENTS.md .', 'mv dir/AGENTS.md src/order.ts .',
    'cmd /c "copy dir\\AGENTS.md/Y"', 'cmd /c "copy dir\\AGENTS.md /YES"', `pwsh -c "Set-Content 'FileSystem::AGENTS.md' x"`,
  ]);
  allows(cwd, 'Bash', ["printf '%s\\n' done", 'test -f src/order.ts', '[ -d src ]', 'touch src/a,b', 'mkdir out/a,b', 'cp src/order.ts dir', "pwsh -c 'Get-Content src/order.ts'"]);
  denies(cwd, 'PowerShell', [
    "Set-Content 'FileSystem::AGENTS.md' x", 'Remove-Item "FileSystem::.forge" -Recurse -Force', "echo hi > 'FileSystem::AGENTS.md'",
    'New-Item alias:ls -Value Set-Content', "Set-Content function:ls 'x'", 'Write-Output tests -OutVariable pwd; echo x > $pwd/order.test.ts',
    'Write-Output .forge/evidence -ov pwd; New-Item $pwd/x', `pwsh -c 'echo "\u2019; New-Item ${target}; echo \u2019"'`,
    'git push -f origin -Force:1', 'Set-Content tests/order.test.ts x -a', "Move-Item tests '-Force'", "Move-Item changes '-Force'", 'Copy-Item dir/AGENTS.md -Force:1', 'Copy-Item dir/AGENTS.md -Recurse:1',
  ]);
  allows(cwd, 'PowerShell', ['Test-Path env:HOME', 'Copy-Item -Path:src/order.ts -Destination:src/copy.ts', "Set-Content src/note.txt 'see https://example.invalid/a'", 'Get-ChildItem src > $null']);
});

test('a word keeps the role that the shell gives it', t => {
  const cwd = project(t);
  for (const dir of ['dir', 'test[s]']) mkdirSync(join(cwd, dir));
  // bash and zsh redirect both streams here, and the words after the file still belong to the command.
  denies(cwd, 'Bash', [
    `touch &>log echo ${target}`, `touch &>>log echo ${target}`, 'tee &>log echo AGENTS.md', 'mv &>log echo tests dir', 'mv &>/dev/null ls changes dir',
    `bash -c 'touch &>log echo ${target}'`, 'git push -f origin &>log echo main',
    // On a case-insensitive disk this runs a program that cannot change the directory of the shell.
    'CD dir && cp x AGENTS.md', 'CD dir && tee AGENTS.md', 'Cd dir && touch AGENTS.md',
  ]);
  denies(cwd, 'PowerShell', [
    'Move-Item tests -`Force', 'Move-Item changes -F`orce', 'mv tests -`Force', 'Rename-Item tests -1', 'Rename-Item changes --x', 'Rename-Item changes -.x',
    'Rename-Item -- changes -Force', 'Rename-Item -NewName moved tests', 'Move-Item tests --', 'tee ]AGENTS.md', 'tee ]tests/order.test.ts', `touch ]${target}`,
    "cd 'test[s]' && Remove-Item order.test.ts", `pwsh -NoProfile -c 'echo "x; Remove-Item AGENTS.md"'`, `tee 'x "y AGENTS.md z" w'`,
    `git push -f origin 'x "y main"'`,
  ]);
  allows(cwd, 'PowerShell', ['cd dir && Get-ChildItem', 'CD dir && Get-ChildItem', 'Rename-Item src/order.ts total.ts', 'Rename-Item -Path src/order.ts -NewName total.ts -Force',
    `Set-Content src/note.txt 'say "hi"'`, 'git commit -m "fix: total"']);
});

test('what the guard refused before the shell reader stays refused', t => {
  const cwd = project(t);
  mkdirSync(join(cwd, 'dir'));
  for (const file of ['src/a', 'src/state.json', 'dir/AGENTS.md']) writeFileSync(join(cwd, file), 'x');
  denies(cwd, 'Bash', [
    "mkdir '$pwd' && rm -r '$pwd/../tests'", "mkdir '$pwd' && echo x > '$pwd/../tests/order.test.ts'",
    'tee >&2 src/a tests/order.test.ts -a', 'cp -t . dir/AGENTS.md', 'cp -t changes/CHG-001 src/state.json', 'mv -ft . dir/AGENTS.md', 'cp --target-directory=. dir/AGENTS.md',
    'find tests $X-delete 2>&1', 'echo x > ./-delete 2>&1; find tests *', 'git --no-pager log $X', 'ls | sort; git diff $X', 'ls | sort; git diff "origin/$X"', "bash -c 'find tests $X' 2>&1",
    'cp -r . changes/n', 'cp -r ../ changes/n', 'echo -delete 2>&1; find tests $_', 'echo --output=AGENTS.md; git --no-pager diff "$_"',
  ]);
  denies(cwd, 'PowerShell', ['Copy-Item -Recurse -Force . changes/n', "git push -f '' origin", "echo '-delete' -OutVariable v 2>&1; find tests $v"]);
  allows(cwd, 'Bash', ["echo '$pwd/../tests'", 'tee -a src/a', 'cp -r src out', 'mv -f src/a src/b', 'git diff "origin/$BRANCH"', 'find "./$DIR" -name "*.ts"', 'echo a; ls $_', 'cp src/a .',
    'git diff main 2>&1', 'npm test 2>&1 | tail $N', 'rg "a.*b" src 2>&1']);
});

test('a word that the shell can turn into an option of a read-only command is refused', t => {
  const cwd = project(t);
  const unclear = (tool: string, commands: readonly string[]) => {
    for (const command of commands) assert.equal(decide(cwd, tool, command), 'EXPANDED_OPTION', command);
  };
  unclear('Bash', ['find $X', 'find tests $X', 'find tests "$X"', 'find tests -na$X', 'find ./$X', 'find "./$@"', 'find "./$a[@]"', 'find . ~', 'find . -name $X', 'find . -del*',
    'find -- "$X"', 'git diff $X', 'git show "$SHA"', 'git diff "$X/src"', 'git diff "a$@"', 'git diff $X -- src', 'git diff --out*', 'git diff ~', 'git branch "$X"', 'command git diff $X',
    'rg $X src', 'rg x --pr*', 'tree $X']);
  // zsh splits these forms into words, also in quotes.
  unclear('Bash', ['git diff "origin/$=X"', 'rg -e "$=X" src', 'find "./$=X"', 'find . -name "$=X"', 'git log -S "$=X"', 'tree -L "$=X"', 'find "./$a[(@)1,2]"',
    'find "./$*[@]"', 'git diff "origin/$*[@]"', 'rg -e "$*[@]" src', 'rg "--glob=$*[@]" x src', 'git log "--since=$=X"', 'git log "--output=$X"', 'git log "--format=$F"', 'rg --engine missing* -- $X']);
  denies(cwd, 'Bash', ['tree -o AGENTS.md', 'tree -oAGENTS.md', 'tree -ao tests/a.test.ts src', 'tree -R -L 1', 'rg -iz x src', 'rg -.z x src']);
  // An option without a known meaning can take the next word, so neither a second option nor -- ends the doubt.
  unclear('Bash', ['find . -name -name "$X"', 'git log -S -- $X', 'git grep -e -- "$X"', 'rg -e -- $X', 'rg -ie -- $X', 'rg -ye -e "$X"', 'rg -ye -- "$X"', 'rg -g "$A" "$B"', 'rg -e a* -- $X']);
  // Windows PowerShell splits a value at a quotation mark, also inside a quoted word.
  unclear('PowerShell', ["git log -S '' -- $x", "rg -e '' -- $x", "rg -ye '' -- $x", 'git diff $x', 'git diff "$x"', 'git diff "origin/$x"', 'git log -S "$x"', 'find tests $x']);
  // Another statement can create the file that the glob then turns into an option, also from the right side of a pipe.
  unclear('Bash', ['mkdir a; rg x *', 'npm test && git diff *', 'rg x * | echo a > out.txt', 'rg x * & echo a > out.txt', 'rg x * | cat > out.txt', "bash -c 'rg x *' | echo a > out.txt",
    'rg x * && true & echo a > out.txt', 'rg x * | head | echo a > out.txt', 'rg x * || true & mkdir a']);
  allows(cwd, 'Bash', ['rg total *.ts && git status', 'rg total *.ts; git log -1', 'git diff *.ts || git status', 'rg total *.ts\nmkdir a', 'rg total *.ts | head -5 && mkdir a']);
  allows(cwd, 'Bash', ['rg total *.ts | head -5', 'cat a.txt | rg total *.ts', 'rg total *.ts 2>/dev/null | wc -l', 'ls; rg total *.ts', 'rg total *.ts || true', 'rg total *.ts; echo done']);
  allows(cwd, 'Bash', ['find "./$DIR" -type f', 'find "$HOME/src" -name a.ts', 'find . -name "$NAME" -maxdepth 2', 'find . -name "*.$EXT"', 'find * -maxdepth 1', 'tree -L 2 -a src', "rg -e '' -- $X", 'find src/*.d',
    'git diff "origin/$B"', 'git diff -- $F', 'git diff --stat -w -- "$F"', 'git log --oneline -5 --format=%h -- "$F"', 'git log -S "$TERM"', 'git show --end-of-options "$SHA"',
    'git rev-parse --verify "$BRANCH"', 'git status "$DIR"', 'git grep -n -e "$P" -- src', 'git diff *', 'rg total *.ts', 'rg "a$" src', 'rg x ~/src',
    'git diff -U3 -- "$FILE"', 'rg -ie "$PATTERN" src', 'rg "--glob=$GLOB" total src', 'git log "--since=$DAY" --oneline', 'rg -tz x src',
    'rg -C2 -e "$PATTERN" src', 'rg -A3 -- "$PATTERN" src', 'git log -n5 -- "$FILE"', 'git log "--format=%h" -- "$FILE"',
    'rg -i -- "$PATTERN" src', 'rg -n -g "*.ts" -e "$PATTERN" src']);
  allows(cwd, 'PowerShell', ['git diff -- $x', 'rg -n -- "$p"']);
  writeFileSync(join(cwd, '-notes.md'), 'x');
  writeFileSync(join(cwd, '-NOTES.TXT'), 'x');
  allows(cwd, 'Bash', ['rg total *.ts']);
  unclear('Bash', ['rg total *.md', 'rg total *.MD', 'rg total *.txt', 'rg total *', 'rg total *s*']);
  writeFileSync(join(cwd, '--pre=x.ts'), 'x');
  unclear('Bash', ['rg total *.ts', 'git diff *', 'find *']);
  allows(cwd, 'Bash', ['rg total src/*.ts', 'git diff -- *']);
});

test('a protected file named in an argument of an inline script is refused', t => {
  const cwd = project(t);
  writeFileSync(join(cwd, 'tsconfig.json'), '{}');
  for (const [tool, command] of [
    ['Bash', `python3 -c "import os,sys; os.unlink(sys.argv[1])" 'tsconfig.json'`], ['Bash', "node -e 'fs.unlinkSync(process.argv[1])' out 'tsconfig.json' /c"],
    ['Bash', "node -e 'fs.unlinkSync(process.argv[1])' 'my app/tsconfig.json'"], ['Bash', "node -e 'fs.unlinkSync(process.argv[1])' 'app/(web)/tsconfig.json'"],
    ['Bash', "node '--eval=fs.unlinkSync(process.argv[1])' 'tsconfig.json'"], ['Bash', "node -e 'fs.unlinkSync(process.argv[1])' -p 'tsconfig.json'"],
    ['Bash', "node -e 'fs.unlinkSync(process.argv[1])' '-dash/x/tsconfig.json'"], ['Bash', "node -e 'fs.unlinkSync(process.argv[1])' tsconfig.json"], ['PowerShell', 'python3 -c "os.unlink(a)" "tsconfig.json" --'],
  ]) assert.equal(decide(cwd, tool, command), 'CONFIG_PROTECTION', command);
  allows(cwd, 'Bash', ["node -e 'fs.unlinkSync(process.argv[1])' 'out/a'", "node -e 'console.log(process.argv[1])' 'tsconfig.json'"]);
});

test('everyday commands with a list, a switch value or a joined pipe keep working', t => {
  const cwd = project(t);
  allows(cwd, 'Bash', ["rg '#include' src/*.ts", 'rg command src/*.ts', 'npm run build |& tail -20', 'ls |& head']);
  allows(cwd, 'PowerShell', ['Remove-Item a.txt,b.txt', 'mkdir a,b', 'Remove-Item dist -Recurse -Confirm:$false', 'Copy-Item src/order.ts out -Force:$true']);
  denies(cwd, 'Bash', ['ls |& tee AGENTS.md', 'set-location src/.. && cd src &&\r\ntee AGENTS.md', 'ls |&> AGENTS.md', 'ls |& find tests $X', 'ls |&', 'ls\nsort src/order.ts; find tests $X', 'ls #x\nfind tests $X']);
  denies(cwd, 'PowerShell', ['Remove-Item src,AGENTS.md', 'Remove-Item tests,src', 'mkdir out,.forge/evidence/x', 'Move-Item tests -Destination:$true', 'Move-Item tests,src out',
    'Remove-Item tests -Recurse -Confirm:$false', 'Copy-Item src/order.ts AGENTS.md -Force:$true', 'git push -f origin -Force:$true', 'Remove-Item dist -Confirm:$x',
    "'x' | Out-File tests/order.test.ts -Append:$false"]);
});

test('a script that PowerShell passes to PowerShell is checked with and without its double quotes', t => {
  const cwd = project(t);
  allows(cwd, 'PowerShell', [`pwsh -Command 'Write-Output "a b"'`, `powershell -NoProfile -c 'Set-Content src/a.ts "x"'`, `pwsh -c 'git log -1 "src"'`]);
  assert.equal(decide(cwd, 'PowerShell', `powershell -Command 'S\`e\`t-C\`o\`ntent changes\\CHG-001\\state.json "{}"'`), 'CONTROL_PLANE_TAMPERING');
  // Without the quotes these are two harmless paths.
  assert.equal(decide(cwd, 'PowerShell', `pwsh -c 'Set-Content changes/CHG-001/a b/../state.json x'`), 'ALLOW');
  assert.equal(decide(cwd, 'PowerShell', `pwsh -c 'Set-Content "changes/CHG-001/a b/../state.json" x'`), 'CONTROL_PLANE_TAMPERING');
  denies(cwd, 'PowerShell', [`pwsh -c 'Write-Output "x; New-Item ${target}"'`, `pwsh -c 'Write-Output "x | tee AGENTS.md"'`, `pwsh -c 'New-Item "${target}"'`,
    `pwsh -c 'Write-Output "a" "x > ${target}"'`, `pwsh -c 'Write-Output ""'`, `pwsh -c 'Write-Output "a\\"'`, `pwsh -c 'Write-Output "a" src\\'`,
    `bash -c 'echo "a b"'`, `cmd /c 'echo "a b"'`, `pwsh -c 'echo "' '"b c"'`, `pwsh -c echo '"a b"'`]);
});

test('an expanded option stays refused however the shell spells the command next to it', t => {
  const cwd = project(t);
  const encoded = Buffer.from('ls | sort', 'utf16le').toString('base64');
  for (const once of ['s\\ort', "'sort'", '/usr/bin/s\\ort', 'which forge', '/usr/bin/which forge', "command '-v' forge", "git '--no-pager' status", "bash -c 'sort'", `pwsh -enc ${encoded}`]) {
    allows(cwd, 'Bash', [once]);
    denies(cwd, 'Bash', [`${once}; find tests $X`, `rg $X src; ${once}`, `${once} && git log $X`, `bash -c 'tree $X'; ${once}`]);
  }
  for (const once of ["'sort'", 's`ort', 'where.exe forge', 'Get-Command forge']) {
    allows(cwd, 'PowerShell', [once]);
    denies(cwd, 'PowerShell', [`${once}; find tests $X`, `rg $X src; ${once}`]);
  }
  allows(cwd, 'Bash', ['ls | s\\ort; find tests -name order.test.ts', 'rg command src/*.ts', "rg 'sort' src/*.ts", 'cd src && rg total *.ts']);
});

test('an argument list is checked as the program receives it', t => {
  const cwd = project(t);
  denies(cwd, 'shell', [
    ['touch', "'", target, "'"], ['git', 'push', '-f', 'origin', 'main', '#'], ['tee', ';', 'which', 'AGENTS.md'],
    ['bash', '-lc', 'git push -f origin', 'topic'], ['bash', '-lc', `echo x > ${target}`],
    ['pwsh', '-NoProfile', '-Command', `New-Item ${target}`],
  ]);
  allows(cwd, 'shell', [['git', 'commit', '-m', 'fix: a; b & (c)'], ['bash', '-lc', 'git status --short 2>&1'], ['ls', '-la']]);
});

test('joining stderr, sorting and lookups are allowed without allowing a write through them', t => {
  const cwd = project(t);
  allows(cwd, 'Bash', [
    'npm test 2>&1', 'npm test 2>&1 | tail -20', 'git status 2>&1', 'which forge 2>&1', 'command -v forge >/dev/null 2>&1',
    'npm run build > build.log 2>&1', 'echo failed >&2', 'git --no-pager status', 'git --no-pager log -3 --oneline', 'ls | sort',
    'ls | sort -u', 'ls | sort -k2,2 -t: -rn | head -5', 'where.exe forge', 'where.exe forge node', 'npm test # quick check',
    '# list the sources\nls src', 'git commit -m "fix: keep {x} & (y); done"', "rg 'a|b' src",
  ]);
  allows(cwd, 'PowerShell', [
    'npm test 2>&1', 'git --no-pager status', 'ls | sort', 'where.exe forge', 'Get-Command forge', 'get-command forge, node',
    'Get-Command forge -ErrorAction SilentlyContinue', 'Get-ChildItem src 2>$null',
  ]);
  denies(cwd, 'Bash', [
    `ls | sort -o ${target}`, 'ls | sort -uo AGENTS.md', 'ls | sort --output=AGENTS.md', 'ls | sort --outp AGENTS.md', 'sort src/order.ts -o AGENTS.md',
    'sort --compress-program=./x src/order.ts', 'sort *', 'sort $x', 'sort /o AGENTS.md src/order.ts', `ls 2>&1 > ${target}`, `ls 2>&1x > ${target}`, `ls >& ${target}`,
    `ls &> ${target}`, `ls 2>&1 | tee ${target}`, 'git --no-pager push -f origin main', 'git --no-pager commit --no-verify',
    'git --no-pager -c core.fsmonitor=x status', 'git --paginate status', `where.exe forge > ${target}`, 'where.exe /r . forge', 'where.exe $x',
  ]);
  denies(cwd, 'PowerShell', [
    `Get-Command forge > ${target}`, `Get-Command (New-Item ${target})`, 'Get-Command $x', 'Get-Command forge | Invoke-Expression',
    `Get-Command forge; New-Item ${target}`, `ls *> ${target}`, 'ls | sort -o AGENTS.md', 'echo a>b',
  ]);
});
