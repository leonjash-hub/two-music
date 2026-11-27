# Two Music — configuración de la versión local y sincronizada

## Importación de música

La importación ya no depende de Cobalt ni de variables `COBALT_*`.

La ventana **Importar desde enlace** ofrece tres acciones reales:

1. **Descargar y guardar audio:** acepta una URL directa a un archivo de audio (por ejemplo MP3, M4A, AAC, OGG, WAV o FLAC). El servidor de origen debe permitir solicitudes desde el dominio de Two Music mediante CORS. Si el origen bloquea CORS, el navegador no puede leer el archivo y la app muestra el motivo y ofrece el método local.
2. **Elegir audio desde mi dispositivo:** abre el selector del PC o celular y guarda los archivos elegidos en IndexedDB. Admite audio y los formatos de video ya aceptados por la app.
3. **Abrir YouTube:** abre el enlace en el reproductor oficial. No promete convertir ni descargar el contenido del video.

Los archivos importados se almacenan en IndexedDB del dispositivo. No se envían a Supabase Storage. Las listas y metadatos se sincronizan aparte según la configuración de Supabase.

## Variables de Cloudflare

Se mantienen las variables existentes de Supabase necesarias para autenticación y sincronización. No hace falta crear `COBALT_API_URL`, `COBALT_API_KEY` ni `COBALT_AUTH_SCHEME` para la importación de audio de esta versión.

## Limitaciones de enlaces directos

Una URL que abre una página web o una página de reproducción no es necesariamente una URL de archivo de audio. El enlace debe entregar el archivo directamente y el servidor debe permitir CORS. Si no lo permite, descarga el archivo en el dispositivo y utiliza **Elegir audio desde mi dispositivo**.

## Almacenamiento

- Audio y video importados: IndexedDB local del dispositivo.
- Playlists, favoritos y metadatos: Supabase Database.
- Supabase Storage: no se utiliza para guardar canciones.

## Transferencia entre dispositivos

La transferencia P2P requiere que ambos dispositivos estén conectados y que la señalización y las políticas de Supabase Realtime estén configuradas correctamente. Esta documentación no implica que la transferencia P2P haya sido probada en producción.
