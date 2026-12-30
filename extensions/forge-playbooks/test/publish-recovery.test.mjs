import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {tmpdir} from 'node:os'
import {basename, dirname, join} from 'node:path'
import {generate, discoverVerificationSkills, HOST_SKILL_ROOTS} from '../src/workspace.mjs'

function fixture(t,refresh){
  const root=fs.mkdtempSync(join(tmpdir(),'pb-retry-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  const add=file=>{
    fs.mkdirSync(dirname(join(root,file)),{recursive:true})
    fs.writeFileSync(join(root,file),'')
  }
  add('api/a.ts')
  if(refresh){
    generate(root,'sample',{write:true})
    add('jobs/queue.mjs')
  }
  const hosts=HOST_SKILL_ROOTS.map(parts=>join(root,...parts,'verify-sample'))
  const pointer=join(root,'.forge-pb','skills','sample','current.json')
  const run=()=>generate(root,'sample',{write:true,refresh,paths:['jobs/queue.mjs']})
  return {root,hosts,pointer,run}
}

const read=path=>fs.existsSync(path)?fs.readFileSync(path,'utf8'):null

function interceptWrite(intercept,run){
  const write=fs.writeFileSync
  fs.writeFileSync=(path,content,options)=>intercept(path,content,options,write)
  syncBuiltinESMExports()
  try{return run()}
  finally{fs.writeFileSync=write;syncBuiltinESMExports()}
}

for(const refresh of [false,true]){
  for(const index of HOST_SKILL_ROOTS.keys()){
    for(const partial of [false,true]){
      test((refresh?'refresh':'draft')+' survives '+(partial?'short write':'write failure')+' at host '+index,t=>{
        const {hosts,pointer,run}=fixture(t,refresh)
        const oldPointer=read(pointer)
        const oldSkills=hosts.map(host=>read(join(host,'SKILL.md')))
        assert.throws(()=>interceptWrite((path,content,options,write)=>{
          if(path.startsWith(hosts[index])&&basename(path)==='SKILL.md'){
            if(partial)write(path,content.slice(0,20),options)
            throw Error('ENOSPC')
          }
          write(path,content,options)
        },run),error=>{
          assert.equal(read(pointer),oldPointer)
          assert.equal(read(join(hosts[index],'SKILL.md')),oldSkills[index])
          assert.match(error.message,/PUBLISH_INCOMPLETE/)
          assert.ok(error.message.includes(HOST_SKILL_ROOTS[index][0]))
          return true
        })
        const recovered=run()
        assert.equal(recovered.written,true)
        assert.equal(JSON.parse(read(pointer)).version,recovered.version)
        const files=fs.readdirSync(hosts[0],{recursive:true}).sort()
        assert.ok(files.includes('SKILL.md'))
        for(const host of hosts){
          assert.deepEqual(fs.readdirSync(host,{recursive:true}).sort(),files)
          for(const name of files.filter(name=>name.endsWith('.md')))
            assert.equal(read(join(host,name)),read(join(hosts[0],name)))
        }
      })
    }
  }
  test((refresh?'refresh':'draft')+' retries after pointer failure without erasing edits',t=>{
    const {hosts,pointer,run}=fixture(t,refresh)
    const oldPointer=read(pointer)
    const edited=join(hosts[0],'features','README.md')
    const fail=(path,content,options,write)=>{
      if(basename(path)==='current.json'){
        write(path,'{',options)
        throw Error('EIO')
      }
      write(path,content,options)
    }
    assert.throws(()=>interceptWrite(fail,run),/PUBLISH_INCOMPLETE.*current.json/)
    assert.equal(read(pointer),oldPointer)
    const expected=read(edited)
    fs.writeFileSync(edited,'manual edit')
    assert.throws(run,/HOST_SKILL_EXISTS/)
    assert.equal(read(pointer),oldPointer)
    assert.equal(read(edited),'manual edit')
    fs.writeFileSync(edited,expected)
    assert.equal(run().written,true)
  })
  test((refresh?'refresh':'draft')+' rechecks earlier hosts before advancing the pointer',t=>{
    const {hosts,pointer,run}=fixture(t,refresh)
    const oldPointer=read(pointer)
    const edited=join(hosts[0],'SKILL.md')
    assert.throws(()=>interceptWrite((path,content,options,write)=>{
      write(path,content,options)
      if(path.startsWith(hosts.at(-1)))write(edited,'manual edit')
    },run),/PUBLISH_INCOMPLETE.*cursor/)
    assert.equal(read(pointer),oldPointer)
    assert.equal(read(edited),'manual edit')
  })
}

test('plain verify is discoverable without treating its host paths as one physical directory',t=>{
  const {root,hosts}=fixture(t,false)
  for(const host of hosts){
    const path=join(dirname(host),'verify')
    fs.mkdirSync(join(path,'features'),{recursive:true})
    fs.writeFileSync(join(path,'SKILL.md'),'## Launch\n## Drive\n')
  }
  assert.deepEqual(discoverVerificationSkills(root),HOST_SKILL_ROOTS.map(parts=>parts.join('/')+'/verify'))
})

test('a truncated stage never becomes the version pointer',t=>{
  const {pointer,run}=fixture(t,true)
  const before=read(pointer)
  assert.throws(()=>interceptWrite((path,content,options,write)=>{
    write(path,basename(path)==='current.json'?'{' :content,options)
  },run),/PUBLISH_INCOMPLETE.*STAGED_CONTENT_MISMATCH/)
  assert.equal(read(pointer),before)
  assert.equal(run().written,true)
})

test('a hand edit during staging is not overwritten by the replacement',t=>{
  const {hosts,pointer,run}=fixture(t,true)
  const before=read(pointer)
  const file=join(hosts[1],'SKILL.md')
  assert.throws(()=>interceptWrite((path,content,options,write)=>{
    write(path,content,options)
    if(path.startsWith(hosts[1])&&basename(path)==='SKILL.md')write(file,'manual')
  },run),/PUBLISH_INCOMPLETE.*HOST_SKILL_EXISTS/)
  assert.equal(read(file),'manual')
  assert.equal(read(pointer),before)
})

test('a symlink pretending to be a plain verification skill is ignored',t=>{
  const {root,hosts}=fixture(t,false)
  fs.mkdirSync(join(root,'elsewhere','features'),{recursive:true})
  fs.writeFileSync(join(root,'elsewhere','SKILL.md'),'## Launch\n## Drive\n')
  fs.mkdirSync(dirname(hosts[0]),{recursive:true})
  fs.symlinkSync(join(root,'elsewhere'),join(dirname(hosts[0]),'verify'),'dir')
  assert.deepEqual(discoverVerificationSkills(root),[])
})

test('draft detects a host conflict before creating the version store',t=>{
  const {root,hosts,run}=fixture(t,false)
  fs.mkdirSync(hosts[0],{recursive:true})
  fs.writeFileSync(join(hosts[0],'SKILL.md'),'user edits')
  assert.throws(run,/HOST_SKILL_EXISTS/)
  assert.equal(fs.existsSync(join(root,'.forge-pb')),false)
})

for(const refresh of [false,true]){
  test((refresh?'refresh':'draft')+' distinguishes pointer cleanup from an incomplete publish',t=>{
    const {pointer,run}=fixture(t,refresh)
    const remove=fs.rmSync
    fs.rmSync=(path,options)=>{
      if(dirname(path)===dirname(pointer)&&basename(path).startsWith('.publish-'))throw Error('EIO')
      return remove(path,options)
    }
    syncBuiltinESMExports()
    try{
      const result=run()
      assert.equal(result.written,true)
      assert.equal(JSON.parse(read(pointer)).version,result.version)
      assert.equal(result.cleanupRequired.reason,'EIO')
      assert.equal(dirname(result.cleanupRequired.stage),dirname(pointer))
      remove(result.cleanupRequired.stage,{recursive:true})
      assert.equal(fs.statSync(pointer).nlink,1)
    }finally{fs.rmSync=remove;syncBuiltinESMExports()}
  })
}
