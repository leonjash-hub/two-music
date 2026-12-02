// Cloudflare Pages Function: POST /api/ytmusic
// Proxy limitado a los endpoints públicos de catálogo de YouTube Music.
const YTM_BASE = 'https://music.youtube.com/youtubei/v1';
const ALLOWED_ENDPOINTS = new Set(['search', 'browse']);

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    }
  });
}

function sameOriginRequest(request) {
  const origin = request.headers.get('Origin');
  if (!origin) return true;
  try {
    return new URL(origin).origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

export async function onRequestOptions({ request }) {
  if (!sameOriginRequest(request)) return json({ ok: false, error: 'Origen no permitido.' }, 403);
  return new Response(null, { status: 204, headers: { 'Allow': 'POST, OPTIONS', 'Cache-Control': 'no-store' } });
}

export async function onRequestGet() {
  return json({ ok: false, error: 'Este endpoint requiere POST.' }, 405);
}

export async function onRequestPost({ request }) {
  if (!sameOriginRequest(request)) return json({ ok: false, error: 'Origen no permitido.' }, 403);

  let incoming;
  try {
    const raw = await request.text();
    if (!raw || raw.length > 180_000) return json({ ok: false, error: 'Solicitud vacía o demasiado grande.' }, 413);
    incoming = JSON.parse(raw);
  } catch {
    return json({ ok: false, error: 'El cuerpo debe ser JSON válido.' }, 400);
  }

  const endpoint = String(incoming?.endpoint || '').replace(/^\/+|\/+$/g, '');
  if (!ALLOWED_ENDPOINTS.has(endpoint)) return json({ ok: false, error: 'Endpoint de YouTube Music no permitido.' }, 400);

  const suppliedBody = incoming?.body;
  if (!suppliedBody || typeof suppliedBody !== 'object' || Array.isArray(suppliedBody)) {
    return json({ ok: false, error: 'Falta el cuerpo de la consulta.' }, 400);
  }

  const clientVersion = String(suppliedBody.context?.client?.clientVersion || '1.20260101.01.00').slice(0, 80);
  const payload = {
    ...suppliedBody,
    context: {
      ...(suppliedBody.context || {}),
      client: { clientName: 'WEB_REMIX', clientVersion, hl: 'es', gl: 'PE' }
    }
  };

  try {
    const upstream = await fetch(`${YTM_BASE}/${endpoint}?prettyPrint=false`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Origin': 'https://music.youtube.com',
        'Referer': 'https://music.youtube.com/',
        'X-YouTube-Client-Name': '67',
        'X-YouTube-Client-Version': clientVersion,
        'Accept-Language': 'es-PE,es;q=0.9,en;q=0.7'
      },
      body: JSON.stringify(payload)
    });
    return new Response(await upstream.text(), {
      status: upstream.status,
      headers: {
        'Content-Type': upstream.headers.get('Content-Type') || 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      }
    });
  } catch (error) {
    return json({ ok: false, error: 'No se pudo conectar con el catálogo de YouTube Music.', detail: String(error?.message || error).slice(0, 240) }, 502);
  }
}
