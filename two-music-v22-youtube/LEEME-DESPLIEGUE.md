# Two Music v22 — Descarga de YouTube integrada

Todo ya está conectado y listo. **No tienes que editar ningún código.**

## Opción A (La más fácil — TODO EN UN SOLO LUGAR con Render)
1. Sube esta carpeta (o el contenido del ZIP) a un repositorio de GitHub.
2. Entra a **render.com** -> **New +** -> **Web Service** y elige tu repositorio.
3. Render detectará automáticamente el archivo `Dockerfile` (ya trae Node.js, `yt-dlp` y `ffmpeg` preinstalados).
4. Pulsa **Create Web Service**.
5. Al terminar, te dará una URL (ej. `https://two-music-youtube.onrender.com`). Ábrela: **ya tienes Two Music y la descarga de YouTube funcionando juntos sin configurar nada más**.

## Opción B (Mantener tu web actual en Cloudflare Pages + Backend en Render)
1. Sube la raíz de este ZIP a **Cloudflare Pages** como siempre haces para actualizar Two Music.
2. Despliega este mismo ZIP (o la carpeta `backend/`) en **Render** o **Railway** como servicio Docker para obtener la URL del servidor (ej. `https://two-music-youtube.onrender.com`).
3. Abre Two Music en Cloudflare Pages -> botón **Añadir desde enlace** -> toca **⚙ Servidor YouTube** -> pega la URL de Render -> pulsa **Guardar**.
4. ¡Listo! Queda guardado para siempre en tu navegador y podrás pegar cualquier enlace de YouTube para descargarlo directo a tu biblioteca offline.

## Probar en tu PC (opcional)
Si tienes Node.js, `yt-dlp` y `ffmpeg` instalados en tu PC:
```bash
cd backend
npm install
npm start
```
Luego abre `http://localhost:3001` en tu navegador.
