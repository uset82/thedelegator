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
- **outcome** — objeto `{ expected, observed }`, los dos objetos de datos con
  hojas de texto, número finito, booleano o `null`. El validador compara los dos
  por su contenido (el orden de las claves da igual): si no son iguales, la fila
  no cuenta (`outcome:mismatch`). Un `outcome` que sea una frase, un array o un
  objeto vacío se rechaza como `outcome:unstructured` o `outcome:empty`. No hay
  lectura de palabras en inglés: una frase que suene a éxito no es evidencia.
- **flight** — la lista ordenada de eventos del vuelo que aterrizó, cada uno
  `{ type, at }` con `type` en `takeoff`, `approach`, `press`, `applied`,
  `release`, `land` y `at` un número finito en milisegundos, no decreciente. La
  secuencia es una gramática, no un conjunto: `takeoff`, cero o más `approach`,
  uno o más pares `press` → `applied` → `release`, y `land`. Cada `press` declara
  `button` (`left`, `middle` o `right`) y `dispatched: true`; su `applied`
  (`changed: true`) va antes del `release`; el `release` (`released: true`,
  `buttons: [...]`) suelta exactamente el botón pulsado y ningún otro; al
  aterrizar no queda ningún botón retenido. Un segundo `press` sin su `release`
  antes de `land` (`flight:not_released`), un `release` de otro botón
  (`flight:mismatched_release`), un `applied` y un `release` intercambiados
  (`flight:order`), un `press` no enviado (`flight:no_action`) o un cambio no
  observado (`flight:no_observed_change`) no cuentan. Dos clics seguidos son dos
  pares completos y sí cuentan. Un vuelo con eventos `cancelled` no es un vuelo
  aterrizado (`flight:malformed`): la cancelación tiene su propio registro.
- **cancellation** — objeto validado aparte por `validateCancellation`:
  `cancelled: true`, `stopAt > 0`, `pressesBeforeStop` entero ≥ 0,
  `pressesAfterStop === 0` (ninguna entrada después de Stop),
  `released: true` y `releaseEvidence` de 6 o más caracteres. Nunca vale una
  frase: `cancellation:input_after_stop`, `cancellation:not_released`,
  `cancellation:no_release_evidence` o `cancellation:malformed` la rechazan.
- **reviewer** — otro miembro del equipo; revisarse a sí mismo no cuenta.
- **kind** — obligatorio y exactamente `real`. `mock`, `simulated`, `synthetic`
  o ausente se rechazan (`kind:mock`, `kind:missing`), igual que las marcas
  `simulated: true`, `synthetic: true`, `mock: true` o `fixture: true`.

Además cada identificador tiene un mínimo: `sha` hexadecimal de 7 a 40
(`HEAD~1`, `develop` o `c4b971` no cuentan), `flightId` de 4 o más sin espacios,
`appVersion` con algún dígito, `reviewer` de 2 o más. Los rellenos que no dicen
nada (`n/a`, `none`, `todo`, `placeholder`, `...`) se rechazan como
`placeholder:<campo>` y los textos demasiado cortos como `thin:<campo>`. El
resultado y la cancelación nunca se aceptan como texto libre.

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
6. Datos mal formados o que no prueban una acción real no cuentan: el vuelo
   (`flight:malformed`, `flight:too_few`, `flight:order`), una acción no enviada
   (`flight:no_action`), un cambio no observado (`flight:no_observed_change`),
   una entrada sin soltar o un `press` sin cerrar antes de aterrizar
   (`flight:not_released`), un `release` de un botón que no era el pulsado o que
   suelta de más (`flight:mismatched_release`), un `outcome` sin datos o que no
   coincide con lo esperado (`outcome:unstructured`, `outcome:empty`,
   `outcome:mismatch`) y una cancelación sucia (`cancellation:*`).
7. La cancelación y el resultado se validan por separado: un registro con
   `status: verified` necesita las dos cosas buenas, y una cancelación correcta
   nunca sustituye a un resultado medido.
8. La matriz vacía no inventa nada: 44 filas sin sha, versión, vuelo, resultado,
   cancelación ni revisor.

## Resultados verificados

Ninguno todavía. Cada ronda real se añade aquí como `### miembro/escenario` con
sus campos `sha`, `appVersion`, `flightId`, `flight`, `outcome`, `cancellation`
y `reviewer`, y solo entonces su casilla de la matriz pasa a ✅ verificado. El
validador de esta matriz es `test/fixtures/flying/matrix.mjs` y sus pruebas
`test/skywake-matrix.test.mjs`. Solo Codex coordina las rondas reales; la
publicación del SHA revisado y la integración a `origin/develop` corresponden a
Antigravity con autorización.
