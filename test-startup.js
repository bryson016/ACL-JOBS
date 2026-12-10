/**
 * Startup path tests for server.js.
 *
 * Uses child processes to test the REAL server startup implementation,
 * not an isolated copy of validateSecrets(). Each test spawns a fresh
 * node process with a controlled environment and verifies the exit code
 * and behavior.
 *
 * Test-only secrets are used. No real secrets are ever exposed.
 */

const { spawn } = require('child_process');
const path = require('path');

const SERVER = path.resolve(__dirname, 'server.js');

// Long test-only secrets (>= 32 chars) that differ from each other.
const JWT_SECRET = 'test-jwt-secret-long-enough-for-unit-testing-12345';
const UPLOAD_SECRET = 'test-upload-signing-secret-long-enough-for-unit-testing-67890';

let passed = 0;
let failed = 0;

const results = [];

function record(name, ok, detail) {
  results.push({ name, ok, detail });
  if (ok) {
    passed++;
    console.log(`PASS: ${name}`);
  } else {
    failed++;
    console.log(`FAIL: ${name} — ${detail}`);
  }
}

/**
 * Spawn `node server.js` with a given env, wait briefly, then check if the
 * process is still running. Returns { code, killed }.
 *
 * We give the process a short grace period because a successful startup
 * keeps the process alive (listening), while a validation failure exits
 * quickly with code 1.
 */
function spawnServer(envOverrides, graceMs = 1500) {
  return new Promise((resolve) => {
    const env = { ...process.env, ...envOverrides };
    // Ensure no DATABASE_URL issues block startup; testConnection failure is non-fatal.
    delete env.DATABASE_URL;
    const child = spawn(process.execPath, [SERVER], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));

    let resolved = false;
    const timer = setTimeout(() => {
      if (resolved) return;
      resolved = true;
      // Process still alive after grace period => startup succeeded (listening).
      try {
        child.kill('SIGTERM');
      } catch (_) {}
      resolve({ code: null, killed: true, stdout, stderr, stillAlive: true });
    }, graceMs);

    child.on('exit', (code, signal) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      resolve({ code, killed: signal !== null, stdout, stderr, stillAlive: false });
    });

    child.on('error', (err) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      resolve({ code: null, error: err.message, stdout, stderr, stillAlive: false });
    });
  });
}

async function run() {
  // ---- Test 1: Missing JWT_SECRET ----
  {
    const r = await spawnServer({ JWT_SECRET: '', UPLOAD_SIGNING_SECRET: UPLOAD_SECRET });
    record(
      'Missing JWT_SECRET → exit code 1',
      r.code === 1 && !r.stillAlive,
      `code=${r.code} stillAlive=${r.stillAlive} stderr=${r.stderr.trim().slice(0, 120)}`
    );
  }

  // ---- Test 2: Missing UPLOAD_SIGNING_SECRET ----
  {
    const r = await spawnServer({ JWT_SECRET: JWT_SECRET, UPLOAD_SIGNING_SECRET: '' });
    record(
      'Missing UPLOAD_SIGNING_SECRET → exit code 1',
      r.code === 1 && !r.stillAlive,
      `code=${r.code} stillAlive=${r.stillAlive} stderr=${r.stderr.trim().slice(0, 120)}`
    );
  }

  // ---- Test 3: Empty secrets ----
  {
    const r = await spawnServer({ JWT_SECRET: '   ', UPLOAD_SIGNING_SECRET: UPLOAD_SECRET });
    record(
      'Empty (whitespace) JWT_SECRET → exit code 1',
      r.code === 1 && !r.stillAlive,
      `code=${r.code} stillAlive=${r.stillAlive} stderr=${r.stderr.trim().slice(0, 120)}`
    );
  }

  // ---- Test 4: Short secrets ----
  {
    const r = await spawnServer({ JWT_SECRET: 'short', UPLOAD_SIGNING_SECRET: 'also-short' });
    record(
      'Short secrets (<32 chars) → exit code 1',
      r.code === 1 && !r.stillAlive,
      `code=${r.code} stillAlive=${r.stillAlive} stderr=${r.stderr.trim().slice(0, 120)}`
    );
  }

  // ---- Test 5: Identical secrets ----
  {
    const same = 'identical-secret-that-is-long-enough-for-testing-12345';
    const r = await spawnServer({ JWT_SECRET: same, UPLOAD_SIGNING_SECRET: same });
    record(
      'Identical secrets → exit code 1',
      r.code === 1 && !r.stillAlive,
      `code=${r.code} stillAlive=${r.stillAlive} stderr=${r.stderr.trim().slice(0, 120)}`
    );
  }

  // ---- Test 6: Valid independent secrets → listener starts ----
  {
    const r = await spawnServer({ JWT_SECRET: JWT_SECRET, UPLOAD_SIGNING_SECRET: UPLOAD_SECRET });
    record(
      'Valid secrets → listener starts (process stays alive)',
      r.stillAlive === true,
      `code=${r.code} stillAlive=${r.stillAlive} stderr=${r.stderr.trim().slice(0, 120)}`
    );
  }

  // ---- Test 7: No unhandled promise rejection on failure ----
  // If .catch() works, there should be no "unhandledRejection" warning on stderr.
  {
    const r = await spawnServer({ JWT_SECRET: '', UPLOAD_SIGNING_SECRET: UPLOAD_SECRET });
    const hasUnhandledRejection = /unhandledRejection/i.test(r.stderr);
    record(
      'Failed validation → no unhandled promise rejection',
      !hasUnhandledRejection,
      `hasUnhandledRejection=${hasUnhandledRejection} stderr=${r.stderr.trim().slice(0, 200)}`
    );
  }

  // ---- Test 8: Importing server.js does not start the server ----
  {
    // Escape backslashes for Windows paths embedded in a -e script string.
    const serverPath = SERVER.replace(/\\/g, '\\\\');
    const checker = `
      const app = require('${serverPath}');
      console.log('imported, app type:', typeof app);
      process.exit(0);
    `;
    const child = spawn(process.execPath, ['-e', checker], {
      env: { ...process.env, JWT_SECRET: JWT_SECRET, UPLOAD_SIGNING_SECRET: UPLOAD_SECRET },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => (err += d.toString()));
    await new Promise((resolve) => {
      child.on('exit', () => resolve());
      setTimeout(() => {
        try { child.kill(); } catch (_) {}
        resolve();
      }, 2000);
    });
    const didNotListen = !/listening/i.test(out + err);
    record(
      'Importing server.js does not start HTTP listener',
      didNotListen && /imported/.test(out),
      `out=${out.trim().slice(0, 120)} err=${err.trim().slice(0, 120)}`
    );
  }

  console.log(`\n${passed} passed, ${failed} failed out of ${results.length}`);
  process.exit(failed > 0 ? 1 : 0);
}

run().catch((err) => {
  console.error('Test harness error:', err);
  process.exit(1);
});