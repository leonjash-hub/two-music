const EDGE_RESOLVER_URL = 'https://twomusic-edge.sebastianwed45.workers.dev';

window.TwoMusicResolver = {
  async resolveAudio(videoId) {
    const res = await fetch(`${EDGE_RESOLVER_URL}/resolve?videoId=${encodeURIComponent(videoId)}`);
    if (!res.ok) throw new Error(`Error del Worker: ${res.status}`);
    const data = await res.json();
    if (!data.ok || !data.proxyDownloadUrl) {
      throw new Error(data.error || 'No se pudo obtener el stream de audio');
    }
    return data; // { ok, clientUsed, title, proxyDownloadUrl, mimeType, ... }
  },

  async downloadAudioBlob(videoId, onProgress) {
    const info = await this.resolveAudio(videoId);
    const audioRes = await fetch(info.proxyDownloadUrl);
    if (!audioRes.ok) throw new Error(`Error descargando stream: ${audioRes.status}`);

    const contentLength = +audioRes.headers.get('Content-Length') || 0;
    const reader = audioRes.body?.getReader();

    if (!reader) {
      const blob = await audioRes.blob();
      return { blob, info };
    }

    const chunks = [];
    let received = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
      if (onProgress && contentLength) {
        onProgress(Math.round((received / contentLength) * 100));
      }
    }

    const blob = new Blob(chunks, { type: info.mimeType || 'audio/mp4' });
    return { blob, info };
  }
};