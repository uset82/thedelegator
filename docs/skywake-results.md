# FS-06 — matriz de resultados reales (SkyWake volando en Windows)

Los 44 objetivos de [skywake-flying.md](skywake-flying.md): 11 miembros × 4 escenarios
(`scene`, `blender`, `arm`, `webots`). Cada fila es un miembro real del equipo; la
columna IDE es su clave de producto, que es la que decide el color del puntero.
El validador de esta matriz es `test/fixtures/flying/matrix.mjs` y sus pruebas
están en `test/skywake-matrix.test.mjs`.

Base auditada: `c4b9719`. Ninguna ronda real se ha ejecutado todavía, así que
ninguna casilla dice verificado.

## Leyenda

| Marca | Estado | ¿Cuenta para los 44? |
| --- | --- | --- |
| ✅ verificado | ronda real con todos los campos y revisión independiente | sí |
| ⛔ bloqueado | el miembro o su cliente no está disponible | no |
| ⏭️ omitido | no se intentó | no |
| ❌ fallo | se intentó y no salió | no |
| ◌ simulado | prueba interna o entorno simulado, no una ejecución real | no, nunca |
| · pendiente | sin ronda todavía | no |

## Matriz 11 × 4

| # | Miembro | IDE | Color | scene | blender | arm | webots |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `antigravity` | `antigravity` | `#7C3AED` | · pendiente | · pendiente | · pendiente | · pendiente |
| 2 | `claude` | `claude_code` | `#D97757` | · pendiente | · pendiente | · pendiente | · pendiente |
| 3 | `workbuddy` | `workbuddy` | `#84CC16` | · pendiente | · pendiente | · pendiente | · pendiente |
| 4 | `deepseek` | `dsh` | `#2563EB` | · pendiente | · pendiente | · pendiente | · pendiente |
| 5 | `opencode` | `opencode` | `#15803D` | · pendiente | · pendiente | · pendiente | · pendiente |
| 6 | `zcode` | `zcode` | `#E11D48` | · pendiente | · pendiente | · pendiente | · pendiente |
| 7 | `grok` | `cursor` | `#334155` | · pendiente | · pendiente | · pendiente | · pendiente |
| 8 | `vsc` | `vscode` | `#38BDF8` | · pendiente | · pendiente | · pendiente | · pendiente |
| 9 | `stepcode` | `stepcode` | `#F472B6` | ⛔ bloqueado | ⛔ bloqueado | ⛔ bloqueado | ⛔ bloqueado |
| 10 | `codex` | `codex` | `#0F766E` | · pendiente | · pendiente | · pendiente | · pendiente |
| 11 | `kavun` | `kavun` | `#DB2777` | · pendiente | · pendiente | · pendiente | · pendiente |

Verificados: 0 / 44

StepCode quedó fuera por decisión de Carlos (avisada por Codex el 1 de enero de
2027): sus cuatro casillas quedan **bloqueadas**, no omitidas ni sustituidas. Se
conservan las 44 filas originales y ningún otro miembro hereda esas casillas.

## Qué necesita cada registro para contar

Tomado de la sección *Acceptance* del contrato:

- **member** — el miembro real del equipo, nunca una clave de producto (`cursor`,
  `claude_code`, `dsh`, `vscode` no son miembros) ni un sustituto.
- **scenario** — uno de `scene`, `blender`, `arm`, `webots`.
- **sha** — el commit exacto probado, en hexadecimal (`c4b9719`).
- **appVersion** — la versión exacta de la aplicación observada.
- **flightId** — el vuelo; un mismo vuelo no puede probar dos destinos.
- **events** — el orden de eventos del vuelo: al menos tres tokens, el primero
  `takeoff` y el último `land`, sin repetir ninguno de los dos en medio, y
  ninguno puede nombrar un fallo. Un `take-off` con guion vale como `takeoff`.
- **outcome** — lo medido comparando la escena desechable antes y después, dicho
  en afirmativo (`ok`, `matched`, `verified`, `unchanged`, `equal`, `same`,
  `confirmed`, `expected`…). Una palabra de fallo (`failed`, `falló`, `mismatch`,
  `error`, `no effect`, `nothing happened`, `unclear`…) lo invalida, aunque el
  resto de campos esté completo y `status` diga `verified`.
- **interruption** — qué pasó al interrumpir con Stop y si se soltó la entrada
  retenida, también en afirmativo y con las mismas palabras de fallo prohibidas.
- **reviewer** — otro miembro del equipo; revisarse a sí mismo no cuenta.
- **kind** — obligatorio y exactamente `real`. `mock`, `simulated`, `synthetic`
  o ausente se rechazan (`kind:mock`, `kind:missing`), igual que las marcas
  `simulated: true`, `synthetic: true`, `mock: true` o `fixture: true`.

Además cada campo tiene un mínimo: `sha` hexadecimal de 7 a 40 (`HEAD~1`,
`develop` o `c4b971` no cuentan), `flightId` de 4 o más sin espacios,
`appVersion` con algún dígito, `outcome` e `interruption` de 10 o más
caracteres. Los rellenos que no dicen nada (`n/a`, `none`, `todo`, `done`,
`placeholder`, `...`) se rechazan como `placeholder:<campo>` y los textos
demasiado cortos como `thin:<campo>`.

Una devolución correcta de la API no prueba visibilidad humana ni el efecto
esperado. No se guardan capturas, texto privado ni secretos.

## Reglas negativas (lo que nunca cuenta)

1. Falta de evidencia: una casilla sin ronda no cuenta, y el validador la nombra
   en `missing` (44 cuando no hay nada).
2. Evidencia duplicada: dos filas para el mismo miembro y escenario, o el mismo
   `flightId` en dos destinos, no cuentan ninguna de las dos.
3. Estados que no son `verified` (pendiente, bloqueado, omitido, fallo) no
   cuentan; si traen datos de una ronda, el validador lo dice con
   `status:<estado>` para que nadie lo lea como aprobado.
4. Simulado nunca cuenta: `kind` distinto de `real` (`kind:simulated`,
   `kind:mock`, `kind:missing`) o `simulated`/`synthetic`/`mock`/`fixture` en
   `true` se rechazan aunque el resto de los campos estén completos.
5. Un sha que no es un commit (`HEAD`, `develop`, vacío) se rechaza.
6. Datos mal formados o contradictorios con `verified` no cuentan: eventos con
   nulos, textos o menos de tres pasos (`events:malformed`, `events:too_few`),
   eventos fuera de orden o sin `takeoff` inicial y `land` final
   (`events:order`), un evento que nombra un fallo, un `outcome` o
   `interruption` negativo (`*:contradicts_verified`) o sin afirmación medida
   (`*:not_affirmative`).
7. La matriz vacía no inventa nada: 44 filas pendientes, sin sha, versión,
   vuelo, eventos, resultado, interrupción ni revisor.

## Resultados verificados

Ninguno todavía. Cada ronda real se añade aquí como `### miembro/escenario` con
sus campos `sha`, `appVersion`, `flightId`, `events`, `outcome`, `interruption`
y `reviewer`, y solo entonces su casilla de la matriz pasa a ✅ verificado. Solo
Codex coordina las rondas reales; la publicación del SHA revisado y la
integración a `origin/develop` corresponden a Antigravity con autorización.
