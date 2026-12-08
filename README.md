# Canción para ti — despliegue en Render
1. Sube esta carpeta a un repo de GitHub.
2. En Render: New → Blueprint → elige el repo (usa render.yaml). Crea `cancion-api` y `cancion-web`.
3. En `cancion-api` define ELEVENLABS_API_KEY y ANTHROPIC_API_KEY (sin ELEVENLABS_API_KEY suena un tono de prueba).
4. Pon la URL real de la API en `web/config.js`, y en WEB_ORIGIN la URL del sitio web. Haz push.
