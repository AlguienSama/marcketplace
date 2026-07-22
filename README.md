# MARCKETPLACE

Marketplace de plugins para Codex.

## Cómo añadirlo

```powershell
codex plugin marketplace add https://umane.emeal.nttdata.com/git/WEAVESATELWEAVESATEL/ai-session-analytics
```

## Plugins disponibles

### `analytics-plugin`

Plugin para guardar analítica enriquecida de las sesiones de Codex.

## Arquitectura actual

El plugin se apoya en hooks de Codex y guarda dos capas de datos:

- `.analytics/raw/<session_id>.events.jsonl`
  Guarda cada hook crudo por sesión sin destruir el payload original. Esta capa puede purgarse al cerrar la sesión con `CODEX_ANALYTICS_RETAIN_RAW_EVENTS=false`.
- `.analytics/YYYY-MM-DD_HH-MM.<session_id>.json`
  Guarda un array con registros `turn_summary` y un `session_summary` final compatible con el formato previo.
- `.analytics/YYYY-MM-DD_HH-MM.<session_id>.md`
  Guarda un informe ejecutivo en Markdown generado desde el resumen normalizado y orientado a documentos tipo `weave.docx`, evitando bloques excesivamente técnicos.

Los hooks activos son:

- `UserPromptSubmit`
- `PreToolUse`
- `PostToolUse`
- `SubagentStart`
- `SubagentStop`
- `Stop`

Cada hook registra el evento crudo y luego regenera el resumen normalizado a partir del JSONL, lo que hace la agregación tolerante a hooks fuera de orden, duplicados y cierres inesperados.

## Validación y privacidad

- Los secretos se redactan por patrón antes de persistir.
- Los payloads y respuestas grandes se truncan de forma configurable.
- Los outputs completos deben leerse desde la capa cruda, salvo que se haya activado su purga al cierre.
- Los snapshots internos de Git se guardan como observaciones de telemetría y no se confunden con comandos del agente.
