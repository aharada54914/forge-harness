const assert = require('node:assert/strict')
const {execFileSync} = require('node:child_process')
const {mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} = require('node:fs')
const {dirname, join} = require('node:path')
const {tmpdir} = require('node:os')
const {Template} = require('aws-cdk-lib/assertions')

const home = mkdtempSync(join(tmpdir(), 'forge-cdk-'))
const cli = join(__dirname,'node_modules/aws-cdk/bin/cdk')
const env = {PATH:dirname(process.execPath), HOME:home, USERPROFILE:home, TEMP:home, TMP:home,
  SystemRoot:process.env.SystemRoot, ComSpec:process.env.ComSpec,
  CDK_HOME:home, AWS_EC2_METADATA_DISABLED:'true',
  CDK_DISABLE_CLI_TELEMETRY:'true', NODE_PATH:join(__dirname,'node_modules')}

function synth(versioned) {
  const output = join(home,versioned ? 'good' : 'bad')
  writeFileSync(join(home,'app.cjs'),[
    "require('node:assert/strict').equal(process.execPath," + JSON.stringify(process.execPath) + ")",
    "const {App, Stack, aws_s3} = require('aws-cdk-lib')",
    "const app = new App()",
    "const stack = new Stack(app, 'LocalOnly')",
    "new aws_s3.Bucket(stack, 'Storage', {versioned:" + versioned + "})",
    "app.synth()"
  ].join('\n'))
  execFileSync(process.execPath, [cli,'synth','--no-lookups','--no-notices','--no-version-reporting',
    '--quiet','--output',output,'--app','node app.cjs'],{cwd:home,env})
  const files = readdirSync(output).filter(f=>f.endsWith('.template.json'))
  assert.deepEqual(files,['LocalOnly.template.json'])
  const template = Template.fromJSON(JSON.parse(readFileSync(join(output,files[0]),'utf8')))
  template.resourceCountIs('AWS::S3::Bucket',1)
  return template
}

try {
  const verify = template=>template.allResourcesProperties('AWS::S3::Bucket',{VersioningConfiguration:{Status:'Enabled'}})
  verify(synth(true))
  const mutant = synth(false)
  const [bucket] = Object.values(mutant.findResources('AWS::S3::Bucket'))
  assert.equal(bucket.Properties?.VersioningConfiguration,undefined)
  assert.throws(()=>verify(mutant),/AWS::S3::Bucket, but none match as expected/)
  console.log('S3 versioning verified. Missing versioning detected.')
} finally {
  rmSync(home,{recursive:true,force:true})
}
