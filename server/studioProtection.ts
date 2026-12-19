import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { join } from 'node:path';
import { protection } from './chatgpt.ts';

// The legacy payload inside DPAPI is UTF-8 base64. Only the transport changes.
// Each request carries a signed little-endian length (negative for decrypt).
const script = `
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security
$r=[IO.BinaryReader]::new([Console]::OpenStandardInput())
$w=[IO.BinaryWriter]::new([Console]::OpenStandardOutput())
$scope=[Security.Cryptography.DataProtectionScope]::CurrentUser
while ($true) {
  try { $n=$r.ReadInt32() } catch { break }
  if ($n -eq 0 -or [Math]::Abs($n) -gt 4194304) { break }
  $b=$r.ReadBytes([Math]::Abs($n))
  if ($b.Length -ne [Math]::Abs($n)) { break }
  if ($n -gt 0) { $v=[Security.Cryptography.ProtectedData]::Protect($b,$null,$scope) }
  else { $v=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,$scope) }
  $w.Write([int]$v.Length)
  $w.Write([byte[]]$v)
  $w.Flush()
  $b=$null
  $v=$null
}`;

export function studioProtection() {
  let worker: ChildProcessWithoutNullStreams | undefined;
  let idle: NodeJS.Timeout | undefined;
  let tail = Promise.resolve();
  function close() {
    clearTimeout(idle);
    const old = worker;
    worker = undefined;
    old?.kill();
  }
  function start() {
    const child = spawn(join(process.env.SystemRoot ?? 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe'),
      ['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true});
    const lost = () => { if (child === worker) close(); };
    child.on('error',lost);
    child.on('exit',lost);
    child.stdin.on('error',lost);
    child.stdout.on('error',lost);
    child.stderr.resume();
    return child;
  }
  async function exchange(input: Buffer, encrypt: boolean) {
    clearTimeout(idle);
    if (process.platform !== 'win32') throw new Error('DPAPI unavailable');
    const child = worker ??= start();
    try {
      return await new Promise<Buffer>((resolve,reject)=>{
        const timer = setTimeout(fail,8000);
        const headerBytes = Buffer.alloc(4);
        let received = 0;
        let result: Buffer | undefined;
        function clear() {
          clearTimeout(timer);
          child.off('exit',fail).off('error',fail);
          child.stdout.off('data',receive).off('error',fail);
          child.stdin.off('error',fail);
        }
        function fail() { clear(); reject(new Error('Canvas protection worker stopped')); }
        function receive(chunk:Buffer) {
          if (!result) {
            const copied = chunk.copy(headerBytes, received);
            received += copied;
            if (received < 4) return;
            const size = headerBytes.readInt32LE();
            if (size <= 0 || size > 4194304) return fail();
            result = Buffer.allocUnsafe(size);
            received = 0;
            chunk = chunk.subarray(copied);
          }
          if (received + chunk.length > result.length) return fail();
          received += chunk.copy(result, received);
          if (received === result.length) { clear(); resolve(result); }
        }
        child.once('exit',fail).once('error',fail);
        child.stdout.on('data',receive).once('error',fail);
        child.stdin.once('error',fail);
        const header=Buffer.alloc(4);
        header.writeInt32LE(encrypt ? input.length : -input.length);
        child.stdin.write(Buffer.concat([header,input]));
      });
    } catch (error) { close(); throw error; }
    finally { idle=setTimeout(close,60000).unref(); }
  }
  function run<T>(task:()=>Promise<T>) {
    const next=tail.then(task);
    tail=next.then(()=>{},()=>{});
    return next;
  }
  return {
    close,
    prepare() {
      if (process.platform !== 'win32' || worker) return;
      worker = start();
      idle = setTimeout(close,60000).unref();
    },
    encrypt: (text:string) => run(async()=>{
      try { return await exchange(Buffer.from(Buffer.from(text).toString('base64')),true); }
      catch { return protection.encrypt(text); }
    }),
    decrypt: (bytes:Buffer) => run(async()=>{
      try { return Buffer.from((await exchange(bytes,false)).toString(),'base64').toString(); }
      catch { return protection.decrypt(bytes); }
    }),
  };
}
