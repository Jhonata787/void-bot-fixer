'use strict';
// Arquivos de credenciais nunca vão para a IA nem para a cópia de teste.
const SECRET_FILE = /(^|\/)(\.env(\.(?!example|sample)[\w-]+)?|creds\.json|\.npmrc|[^/]*(session|sessao|auth_info|baileys_auth|qrcode|auth_state)[^/]*\/(?!.*\.(c|m)?js$).*|[^/]*\.session(\.json)?|session\.data\.json|[^/]*\.(pem|key))$/i;

const PATTERNS = [
  /\b(sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{30,}|gh[pousr]_[A-Za-z0-9]{30,}|\d{8,10}:[A-Za-z0-9_-]{35})\b/g,
  /((?:api[_-]?key|apikey|token|secret|senha|password|client[_-]?secret)["']?\s*[:=]\s*["'`])([^"'`\n$]{6,})(?=["'`])/gi,
  /(mongodb(?:\+srv)?:\/\/|postgres(?:ql)?:\/\/|mysql:\/\/|redis:\/\/)([^\s"'`/]+:[^\s"'`@]+)(?=@)/gi,
  /((?:owner|dono|numero|number|botnumber|ownernumber|nomorowner)\w*["']?\s*[:=]\s*\[?\s*["'`])(\+?\d{10,15})/gi,
];

function createVault() {
  const byToken = new Map(), byValue = new Map();
  const token = (value) => {
    if (!byValue.has(value)) {
      const t = `__VBF_SECRET_${byValue.size + 1}__`;
      byValue.set(value, t);
      byToken.set(t, value);
    }
    return byValue.get(value);
  };
  return {
    redact(text) {
      return PATTERNS.reduce((out, re, i) =>
        out.replace(re, (m, a, b) => (i === 0 ? token(m) : a + token(b))), text);
    },
    restore: (text) => text.replace(/__VBF_SECRET_\d+__/g, (t) => byToken.get(t) ?? t),
  };
}

module.exports = { SECRET_FILE, createVault };
