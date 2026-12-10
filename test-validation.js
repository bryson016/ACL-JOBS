// Test validation logic
process.env.JWT_SECRET = '';
process.env.UPLOAD_SIGNING_SECRET = 'valid-secret-that-is-long-enough-for-testing-purposes';

function validateSecrets() {
  const jwtSecret = process.env.JWT_SECRET;
  const uploadSigningSecret = process.env.UPLOAD_SIGNING_SECRET;

  if (!jwtSecret || jwtSecret.trim() === '') {
    throw new Error('JWT_SECRET environment variable is required but not set');
  }
  if (!uploadSigningSecret || uploadSigningSecret.trim() === '') {
    throw new Error('UPLOAD_SIGNING_SECRET environment variable is required but not set');
  }
  if (jwtSecret === uploadSigningSecret) {
    throw new Error('UPLOAD_SIGNING_SECRET must be different from JWT_SECRET (key separation required)');
  }
  if (jwtSecret.length < 32) {
    throw new Error('JWT_SECRET must be at least 32 characters long');
  }
  if (uploadSigningSecret.length < 32) {
    throw new Error('UPLOAD_SIGNING_SECRET must be at least 32 characters long');
  }
}

console.log('Running validation tests...');

try {
  validateSecrets();
  console.log('Test 1 FAILED: Should have thrown for missing JWT_SECRET');
} catch (e) {
  console.log('Test 1 PASSED:', e.message);
}

// Test 2: Missing UPLOAD_SIGNING_SECRET
process.env.JWT_SECRET = 'valid-jwt-secret-that-is-long-enough-for-testing';
process.env.UPLOAD_SIGNING_SECRET = '';

try {
  validateSecrets();
  console.log('Test 2 FAILED: Should have thrown for missing UPLOAD_SIGNING_SECRET');
} catch (e) {
  console.log('Test 2 PASSED:', e.message);
}

// Test 3: Same secrets
process.env.JWT_SECRET = 'same-secret-for-both';
process.env.UPLOAD_SIGNING_SECRET = 'same-secret-for-both';

try {
  validateSecrets();
  console.log('Test 3 FAILED: Should have thrown for same secrets');
} catch (e) {
  console.log('Test 3 PASSED:', e.message);
}

// Test 4: Short secrets
process.env.JWT_SECRET = 'short';
process.env.UPLOAD_SIGNING_SECRET = 'also-short';

try {
  validateSecrets();
  console.log('Test 4 FAILED: Should have thrown for short secrets');
} catch (e) {
  console.log('Test 4 PASSED:', e.message);
}

// Test 5: Valid secrets
process.env.JWT_SECRET = 'valid-jwt-secret-that-is-long-enough-for-testing-purposes';
process.env.UPLOAD_SIGNING_SECRET = 'valid-upload-secret-that-is-long-enough-for-testing-purposes';

try {
  validateSecrets();
  console.log('Test 5 PASSED: Valid secrets accepted');
} catch (e) {
  console.log('Test 5 FAILED:', e.message);
}

console.log('All tests completed.');