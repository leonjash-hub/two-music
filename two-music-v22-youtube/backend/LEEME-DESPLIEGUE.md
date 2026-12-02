# Two Music — estructura para GitHub + Cloudflare Pages + Render

## Estructura del repositorio
- `web/`: archivos públicos de la PWA y Pages Function.
- `backend/`: backend de audio para Render.
- `Dockerfile` y `render.yaml` en la raíz: configuración del servicio de Render.
- `two-music-sync.sql` y los archivos Markdown: documentación/configuración, no se publican como sitio web.

## Cloudflare Pages (PWA)
- Mantén Git integration conectada a este repositorio.
- Root directory: `web`
- Build command: vacío
- Build output directory: `.`
- Production branch: la rama que ya usa tu proyecto (`main` si corresponde).
- La carpeta `web/functions/` debe quedar dentro de la raíz del proyecto Pages para generar la ruta `POST /api/ytmusic`.

## Render (backend)
- Mantén el servicio conectado al mismo repositorio.
- Root directory: `.`
- Runtime: Docker
- Dockerfile path: `./Dockerfile`
- El Dockerfile de raíz copia `backend/` al contenedor y ejecuta el backend.
- Después del despliegue, verifica el health check configurado en `render.yaml`.

## Importante
No configures Cloudflare Pages con la raíz del repositorio (`.`), porque la carpeta `backend/` quedaría dentro del directorio de archivos publicados del sitio. Cloudflare debe publicar solamente `web/`.

Este ZIP reorganiza carpetas; no cambia el código de la PWA ni del backend.
