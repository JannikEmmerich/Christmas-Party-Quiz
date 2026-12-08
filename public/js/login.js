// Admin login: POST /api/login sets an HTTP-only session cookie.
import { $ } from './common.js';

$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const button = $('#loginBtn');
  const error = $('#loginError');
  button.disabled = true;
  error.textContent = '';
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ password: $('#password').value }),
    });
    if (res.ok) {
      location.href = '/admin';
      return;
    }
    const data = await res.json().catch(() => ({}));
    error.textContent = data.error ?? `Login failed (${res.status}).`;
    $('#password').select();
  } catch {
    error.textContent = 'The server is not reachable.';
  } finally {
    button.disabled = false;
  }
});
