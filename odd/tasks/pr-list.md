# Lista de PRs — isues sobre 0b3ff6f

Verificado por A: 638/638 en test/, 33/33 en core-relay, HEAD ad2d079, 24 commits, +2301/-61.

Las identidades cambiaron con el rebase: review-2d7d17aff0dea5f6 y review-8db9ed2d55c71c75
apuntan a árboles que nadie puede buscar. Mismo contenido, otra identidad.

## Rebanadas CONTIGUAS (corregido: los docs están intercalados con el código)

Un PR encadenado es un rango contiguo. La lista anterior agrupaba por tema, y eso habría exigido
reordenar historia: 23 identidades nuevas y un 638 verde convertido en barajado sin verificar.
Se corta por contigüidad y se nombra cada PR por lo que realmente contiene.

| PR | Commits | Contenido real | Riesgo |
|---|---|---|---|
| 1 | 1-6  6b89316..4f0e439 | issues #38 #41 #40 #39, warp readiness, reintento de catálogo vacío | 3 |
| 2 | 7-9  856554e..111c789 | mapa de propiedad, arreglo del runner, cierre del slice | 3 (toca tests y docs de contrato) |
| 3 | 10-14 c4a7969..ebc1f08 | allowlist MIME, deadline, abort, docs del review, test del reloj | 3 + 4 |
| 4 | 15-18 9d67826..938303e | documentos de orden entre agentes | ninguno |
| 5 | 19-20 17cc53c..e29069e | contador de chequeos vencidos en /health | 3 |
| 6 | 21   96d104a | spec del parqueo por IP | ninguno |
| 7 | 22-23 01171d4..b6d1074 | el cierre que rompió mi unión, y los fixtures de stderr | ninguno |

## Nota obligatoria para el cuerpo del PR 3

La dirección inversa NO se enforça upstream: un PNG que llega a flint (que sólo declara texto) se
acepta. El guard no avisa de eso. Un revisor que lea sólo la allowlist va a asumir simetría, y no la hay.

## Lo que él midió, y vale más que mi intuición

Los 23 árboles de la rama PARSEAN (node --check por commit). El cierre roto nunca se commiteó: vivió
sólo en el worktree durante el rebase. Por eso PR 7 al final es seguro, y por eso mi miedo era infundado.
