/* Autenticación del navegador (compartida por el Centro de Control y el Visor Gerencial).
 * - Modo demostración (authRequired=false): no hace nada y fetch/WebSocket funcionan sin credenciales.
 * - Modo seguro: pide usuario/contraseña a ESTE sitio (/auth/login), guarda el token firmado en
 *   sessionStorage y lo envía como `Authorization: Bearer` (REST) o subprotocolo (WebSocket). */
(() => {
  const cfg = window.MVTS_CONFIG || {};
  const STORAGE_KEY = `mvts.token.${cfg.role || 'web'}`;
  const required = cfg.authRequired === true;

  function readSession() {
    try {
      const session = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || 'null');
      if (session && typeof session.token === 'string' && session.expiresAt * 1000 > Date.now()) return session;
    } catch (_err) { /* sesión corrupta: se ignora */ }
    sessionStorage.removeItem(STORAGE_KEY);
    return null;
  }

  function logout() {
    sessionStorage.removeItem(STORAGE_KEY);
    window.location.reload();
  }

  function node(tag, props = {}, style = {}) {
    const element = document.createElement(tag);
    Object.assign(element, props);
    Object.assign(element.style, style);
    return element;
  }

  function showLogin() {
    return new Promise((resolve) => {
      const overlay = node('div', {}, {
        position: 'fixed', inset: '0', background: 'rgba(2,6,23,0.94)', zIndex: '10000',
        display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: 'system-ui, sans-serif'
      });
      const form = node('form', {}, {
        background: '#0f172a', border: '1px solid #334155', borderRadius: '12px', padding: '28px',
        width: 'min(360px, 90vw)', color: '#e2e8f0', display: 'flex', flexDirection: 'column', gap: '12px'
      });
      const inputStyle = {
        padding: '10px', borderRadius: '8px', border: '1px solid #475569', background: '#1e293b', color: '#f8fafc'
      };
      const title = node('h2', {
        textContent: cfg.role === 'manager' ? 'Acceso de Gerencia' : 'Acceso de Operador'
      }, { margin: '0 0 4px' });
      const user = node('input', { type: 'text', placeholder: 'Usuario', autocomplete: 'username', required: true }, inputStyle);
      const pass = node('input', { type: 'password', placeholder: 'Contraseña', autocomplete: 'current-password', required: true }, inputStyle);
      const error = node('div', {}, { color: '#fca5a5', minHeight: '1.2em', fontSize: '0.85rem' });
      const submit = node('button', { type: 'submit', textContent: 'Ingresar' }, {
        padding: '10px', borderRadius: '8px', border: '0', background: '#2563eb', color: '#fff', cursor: 'pointer'
      });
      form.append(title, user, pass, error, submit);
      overlay.append(form);
      document.body.append(overlay);
      user.focus();

      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        submit.disabled = true;
        error.textContent = '';
        try {
          const res = await fetch('/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: user.value, password: pass.value })
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
          sessionStorage.setItem(STORAGE_KEY, JSON.stringify(data));
          overlay.remove();
          resolve(data);
        } catch (err) {
          error.textContent = err.message;
          pass.value = '';
          submit.disabled = false;
        }
      });
    });
  }

  function addLogoutButton(session) {
    const button = node('button', { textContent: `Cerrar sesión (${session.subject})` }, {
      position: 'fixed', right: '10px', bottom: '10px', zIndex: '9000', padding: '6px 10px', borderRadius: '8px',
      border: '1px solid #475569', background: '#0f172a', color: '#e2e8f0', cursor: 'pointer', fontSize: '0.75rem'
    });
    button.addEventListener('click', logout);
    document.body.append(button);
  }

  const ready = (async () => {
    if (!required) return null;
    const session = readSession() || (await showLogin());
    addLogoutButton(session);
    return session;
  })();

  async function authFetch(url, options = {}) {
    if (!required) return fetch(url, options);
    const session = readSession();
    if (!session) {
      logout();
      throw new Error('Sesión expirada');
    }
    const headers = new Headers(options.headers || {});
    headers.set('Authorization', `Bearer ${session.token}`);
    const res = await fetch(url, { ...options, headers });
    if (res.status === 401) {
      logout();
    }
    return res;
  }

  /** Subprotocolos para `new WebSocket(url, protocols)`. */
  function wsProtocols() {
    if (!required) return undefined;
    const session = readSession();
    return session ? ['mvts.v1', `bearer.${session.token}`] : undefined;
  }

  window.MVTSAuth = { ready, fetch: authFetch, wsProtocols, logout, required };
})();
