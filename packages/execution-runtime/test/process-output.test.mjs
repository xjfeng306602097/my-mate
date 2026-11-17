import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {ProcessOutputCapture,readOutputPage,captureProcessOutput} from '../dist/process-output.js';
import {nativeSandboxInvocation} from '../dist/native-sandbox.js';

function temporary(t) {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'my-mate-output-test-'));
  t.after(()=>{
    assert.ok(path.resolve(directory).startsWith(path.resolve(os.tmpdir())+path.sep));
    fs.rmSync(directory,{recursive:true,force:true});
  });
  return directory;
}

test('small output keeps its exact content and creates no spool file',t=>{
  const directory=temporary(t),capture=new ProcessOutputCapture(directory);
  capture.append('stdout','hello\n');capture.append('stderr','warning');
  assert.deepEqual(capture.finish(),{stdout:'hello\n',stderr:'warning'});
  assert.deepEqual(fs.readdirSync(directory),[]);
});

test('large Unicode and escaped output round-trips contiguous, bounded verified pages',t=>{
  const directory=temporary(t),capture=new ProcessOutputCapture(directory);
  const original=Buffer.from(('中🙂\\\u0000abc\n').repeat(3000));
  for(let i=0;i<original.length;i+=79)capture.append('stdout',original.subarray(i,i+79));
  const result=capture.finish(),reference=result.stdout_ref;
  assert.ok(reference);assert.ok(Buffer.byteLength(result.stdout)<=8192);
  assert.equal(reference.bytes,original.length);
  assert.equal(reference.sha256,createHash('sha256').update(original).digest('hex'));
  const first=readOutputPage(directory,reference,1),pages=[];let offset=0;
  for(let page=1;page<=first.page_count;page++) {
    const value=readOutputPage(directory,reference,page);
    assert.equal(value.byte_offset,offset);offset=value.next_byte_offset;
    assert.ok(Buffer.byteLength(JSON.stringify(value))<20*1024);
    pages.push(value.content);
  }
  assert.equal(offset,original.length);assert.equal(pages.join(''),original.toString('utf8'));
  fs.appendFileSync(path.join(directory,reference.relative_path),'tampered');
  assert.throws(()=>readOutputPage(directory,reference,1),{code:'process_output_digest_mismatch'});
  assert.throws(()=>readOutputPage(directory,{...reference,relative_path:'../secret'},1),{code:'process_output_invalid_reference'});
});

test('streaming capture preserves more than the former four-MiB memory limit',async t=>{
  const directory=temporary(t);
  const result=await captureProcessOutput({executable:process.execPath,args:['-e',"process.stdout.write('x'.repeat(5*1024*1024));process.stderr.write('done')"],directory,timeout:10000});
  assert.equal(result.stdout_ref?.bytes,5*1024*1024);assert.equal(result.stderr,'done');
  assert.equal(fs.statSync(path.join(directory,result.stdout_ref.relative_path)).size,5*1024*1024);
  assert.equal(result.stdout.length,8192);
});

test('disk exhaustion is an explicit failure rather than a truncated success',t=>{
  const capture=new ProcessOutputCapture(temporary(t),{inlineBytes:8,diskBytes:16});
  capture.append('stdout','123456789');
  assert.throws(()=>capture.append('stdout','more than the remaining bytes'),{code:'process_output_limit'});
  assert.throws(()=>capture.finish(),{code:'process_output_limit'});
});

test('unknown native policy fails closed before starting a process',()=>{
  assert.throws(()=>nativeSandboxInvocation('node',[],{cwd:os.tmpdir(),env:{MY_MATE_NATIVE_SANDBOX:'unknown'}}),{code:'native_sandbox_policy_invalid'});
  if(process.platform!=='linux')assert.throws(()=>nativeSandboxInvocation('node',[],{cwd:os.tmpdir(),env:{MY_MATE_NATIVE_SANDBOX:'landlock'}}),{code:'native_sandbox_unavailable'});
});
