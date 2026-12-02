const ALLOWED_ENDPOINTS = new Set(['browse', 'search', 'next']);

export async function onRequestPost({ request }) {
  try {
    const { endpoint, body } = await request.json();

    if (!ALLOWED_ENDPOINTS.has(endpoint) || !body) {
      return new Response(JSON.stringify({ error: 'Endpoint no permitido' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    const ytRes = await fetch(
      `https://music.youtube.com/youtubei/v1/${endpoint}?prettyPrint=false`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36',
          'Origin': 'https://music.youtube.com',
          'Referer': 'https://music.youtube.com/'
        },
        body: JSON.stringify(body)
      }
    );

    const data = await ytRes.text();
    return new Response(data, {
      status: ytRes.status,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err.message }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' }
    });
  }
}