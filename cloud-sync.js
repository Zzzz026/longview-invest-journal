/* ==========================================================================
   长线手记 · 私有 GitHub Gist 端到端加密跨设备同步 (cloud-sync.js)
   - 浏览器仅记住 Gist ID 和同步时间；可信设备可另存本机加密凭证
   - 上传前使用浏览器原生 Web Crypto (PBKDF2-SHA256 + AES-256-GCM) 本地加密
   - 强制创建私有 Gist (public: false)，文件名固定为 longview-ledger.enc.json
   ========================================================================== */

const GIST_CONFIG_KEY = 'longview_gist_sync_v1';
const GIST_FILENAME = 'longview-ledger.enc.json';
const PBKDF2_ITERATIONS = 600000;
const MAX_ENVELOPE_BYTES = 750000;

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function ensureCryptoAvailable() {
  if (!window.crypto?.subtle) {
    throw new Error('当前环境不支持浏览器加密接口（需要 HTTPS 或 localhost/127.0.0.1）。');
  }
}

async function deriveAesKey(passphrase, salt, iterations = PBKDF2_ITERATIONS) {
  ensureCryptoAvailable();
  const encoder = new TextEncoder();
  const baseKey = await window.crypto.subtle.importKey(
    'raw',
    encoder.encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return window.crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt,
      iterations,
      hash: 'SHA-256'
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function encryptLedgerJson(plainJsonText, passphrase) {
  const secret = String(passphrase || '');
  if (secret.length < 12) {
    throw new Error('上传请使用至少 12 个字符的独立加密口令。');
  }
  ensureCryptoAvailable();
  const salt = window.crypto.getRandomValues(new Uint8Array(16));
  const iv = window.crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAesKey(secret, salt, PBKDF2_ITERATIONS);
  const plainBytes = new TextEncoder().encode(plainJsonText);
  const cipherBuf = await window.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plainBytes);

  return JSON.stringify({
    format: 'longview-encrypted-v1',
    kdf: 'PBKDF2-SHA256',
    iterations: PBKDF2_ITERATIONS,
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(cipherBuf)),
    updatedAt: new Date().toISOString()
  }, null, 2);
}

export async function decryptLedgerJson(envelopeText, passphrase) {
  const secret = String(passphrase || '');
  if (!secret) {
    throw new Error('请输入加密口令后再解密云端账本。');
  }
  let envelope;
  try {
    envelope = JSON.parse(envelopeText);
  } catch (_) {
    throw new Error('云端 Gist 文件不是有效的 JSON 格式。');
  }
  if (!envelope || envelope.format !== 'longview-encrypted-v1'
      || envelope.kdf !== 'PBKDF2-SHA256'
      || !envelope.salt || !envelope.iv || !envelope.ciphertext
      || !Number.isInteger(envelope.iterations) || envelope.iterations < 150000
      || envelope.iterations > 600000 || envelopeText.length > MAX_ENVELOPE_BYTES) {
    throw new Error('云端文件格式不匹配（未找到长线手记加密信封）。');
  }
  const salt = base64ToBytes(envelope.salt);
  const iv = base64ToBytes(envelope.iv);
  const ciphertext = base64ToBytes(envelope.ciphertext);
  if (salt.length !== 16 || iv.length !== 12 || ciphertext.length < 16) {
    throw new Error('加密信封的长度不符合要求。');
  }
  const key = await deriveAesKey(secret, salt, envelope.iterations);

  try {
    const plainBuf = await window.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
    return new TextDecoder().decode(plainBuf);
  } catch (_) {
    throw new Error('解密失败：加密口令不正确或云端密文已损坏。');
  }
}

export function loadGistSyncConfig() {
  try {
    const raw = localStorage.getItem(GIST_CONFIG_KEY);
    if (!raw) return { gistId: '', lastSyncedAt: '' };
    const parsed = JSON.parse(raw);
    const config = {
      gistId: String(parsed.gistId || ''),
      lastSyncedAt: String(parsed.lastSyncedAt || '')
    };
    if ('token' in parsed || 'passphrase' in parsed) saveGistSyncConfig(config);
    return config;
  } catch (_) {
    return { gistId: '', lastSyncedAt: '' };
  }
}

export function saveGistSyncConfig(config) {
  try {
    localStorage.setItem(GIST_CONFIG_KEY, JSON.stringify({
      gistId: String(config.gistId || '').trim(),
      lastSyncedAt: String(config.lastSyncedAt || '')
    }));
  } catch (_) {
    // Ignore storage errors
  }
}

export function clearGistSyncConfig() {
  try {
    localStorage.removeItem(GIST_CONFIG_KEY);
  } catch (_) {}
}

function buildGithubHeaders(token) {
  const cleaned = String(token || '').trim();
  if (!cleaned) {
    throw new Error('请先填写具有 gist 权限的 GitHub Personal Access Token。');
  }
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${cleaned}`,
    'Content-Type': 'application/json',
    'X-GitHub-Api-Version': '2022-11-28'
  };
}

function mapGithubError(status) {
  if (status === 401) return 'GitHub Token 无效或已过期，请检查后重试。';
  if (status === 403) return 'GitHub 拒绝访问：请确认 Token 已勾选 gist 权限且未触发限流。';
  if (status === 404) return '未找到对应的 Gist ID（或当前 Token 无权访问该私有 Gist）。';
  return `GitHub Gist 请求失败（HTTP ${status}）。`;
}

function gistUrl(id) {
  if (!/^[a-f0-9]{20,64}$/i.test(id)) throw new Error('请填写有效的 Gist ID。');
  return 'https://api.github.com/gists/' + id;
}

async function readSecretGist(id, headers, signal) {
  const response = await fetch(gistUrl(id), { headers, signal, redirect: 'error', cache: 'no-store' });
  if (!response.ok) throw new Error(mapGithubError(response.status));
  const data = await response.json();
  if (data.public !== false) throw new Error('该 Gist 是公开列表项，请选择已有的 Secret Gist 或创建新项目。');
  if (!Object.hasOwn(data.files || {}, GIST_FILENAME)) throw new Error('该 Gist 不是长线手记的加密备份。');
  return data;
}

export async function pushLedgerToGist(ledgerObj, { token, gistId, passphrase, lastSyncedAt, expectedContent, guard, signal }) {
  const headers = buildGithubHeaders(token);
  const trimmedId = String(gistId || '').trim();
  const isUpdate = Boolean(trimmedId);
  const url = isUpdate ? gistUrl(trimmedId) : 'https://api.github.com/gists';
  const encryptedContent = await encryptLedgerJson(JSON.stringify(ledgerObj), passphrase);
  if (encryptedContent.length > MAX_ENVELOPE_BYTES) throw new Error('加密备份超出同步大小上限，请使用本地 JSON 导出。');

  if (isUpdate) {
    const existing = await readSecretGist(trimmedId, headers, signal);
    if (!lastSyncedAt || existing.updated_at !== lastSyncedAt) {
      throw new Error('该 Gist 已有其他版本。请先导出当前浏览器的账本，再拉取确认后继续。');
    }
    if (expectedContent!=null && existing.files[GIST_FILENAME].content!==expectedContent)
      throw new Error('检测到其他写入，请重新核对两端账本。');
  }
  guard?.();
  const body = {
    description: 'Longview Invest Journal Encrypted Ledger (Private)',
    ...(isUpdate ? {} : { public: false }),
    files: {
      [GIST_FILENAME]: {
        content: encryptedContent
      }
    }
  };

  const response = await fetch(url, {
    signal,
    method: isUpdate ? 'PATCH' : 'POST',
    headers,
    redirect: 'error',
    body: JSON.stringify(body)
  });

  if (!response.ok) {
    throw new Error(mapGithubError(response.status));
  }
  const data = await response.json();
  return {
    gistId: data.id || trimmedId,
    updatedAt: data.updated_at || new Date().toISOString(),
    content: encryptedContent,
    created: !isUpdate
  };
}

export async function pullLedgerFromGist({ token, gistId, passphrase, signal }) {
  const headers = buildGithubHeaders(token);
  const trimmedId = String(gistId || '').trim();
  if (!trimmedId) {
    throw new Error('请先填写要拉取的 Gist ID。');
  }

  const data = await readSecretGist(trimmedId, headers, signal);
  const file = data.files[GIST_FILENAME];
  if (file.truncated) throw new Error('云端密文超过可读取大小，请使用本地备份。');
  const content = file.content || '';

  const plainJson = await decryptLedgerJson(content, passphrase);
  return {
    content,
    plainJson,
    updatedAt: data.updated_at || new Date().toISOString()
  };
}

// 可信设备单独授权。持久化的 CryptoKey 不能导出，但同源脚本仍可使用它。
const vaultScope=new URL('./',import.meta.url).pathname;
export const TRUST_MARKER='longview_trust_v1:'+vaultScope;
export function trustId() {
  try {return localStorage.getItem(TRUST_MARKER) || '';} catch (_) {return '';}
}

function deviceRecord(id,mode,record) {
  return new Promise((resolve,reject)=>{
    const request=indexedDB.open('longview_device_v1:'+vaultScope,1);
    let stopped=false;
    const fail=()=>{stopped=true;reject(new Error('设备存储不可用'));};
    request.onblocked=request.onerror=fail;
    request.onupgradeneeded=()=>request.result.createObjectStore('device');
    request.onsuccess=()=>{
      const db=request.result;
      try {
        if (stopped) return;
        const tx=db.transaction('device',mode==='read'?'readonly':'readwrite');
        const store=tx.objectStore('device');
        const op=mode==='read'?store.get(id):mode==='remove'?store.delete(id):store.add(record,id);
        tx.oncomplete=()=>resolve(op.result);
        tx.onabort=fail;
      } catch (_) {fail();} finally {db.close();}
    };
  });
}

function params(id,gistId,iv) {
  const additionalData=new TextEncoder().encode(JSON.stringify([location.origin,vaultScope,id,gistId]));
  return {name:'AES-GCM',iv,additionalData};
}

export async function recallDevice(id,gistId) {
  const {key,iv,box}=await deviceRecord(id,'read');
  if (key.extractable!==false || key.algorithm.name!=='AES-GCM' || key.algorithm.length!==256) throw new Error();
  const bytes=await crypto.subtle.decrypt(params(id,gistId,iv),key,box);
  try {
    const [token,passphrase]=JSON.parse(new TextDecoder().decode(bytes));
    if (typeof token!=='string' || !token || typeof passphrase!=='string' || passphrase.length<12) throw new Error();
    return {token,passphrase,gistId};
  } finally {new Uint8Array(bytes).fill(0);}
}

export async function rememberDevice({token,passphrase,gistId},valid) {
  const id=crypto.randomUUID();
  const key=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const bytes=new TextEncoder().encode(JSON.stringify([token,passphrase]));
  let box;
  try {box=await crypto.subtle.encrypt(params(id,gistId,iv),key,bytes);}
  finally {bytes.fill(0);}
  if (!valid() || trustId()) throw new Error();
  await deviceRecord(id,'save',{key,iv,box});
  try {
    const check=await recallDevice(id,gistId);
    if (!valid() || trustId() || token!==check.token || passphrase!==check.passphrase) throw new Error();
    localStorage.setItem(TRUST_MARKER,id);
    return id;
  } catch (error) {
    await deviceRecord(id,'remove');
    throw error;
  }
}

export async function forgetDevice(id) {
  if (!id) return;
  if (trustId()===id) localStorage.removeItem(TRUST_MARKER);
  await deviceRecord(id,'remove');
}
