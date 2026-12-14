# Lista de PRs — isues sobre 0b3ff6f

Verificado por A, no por reporte: 638/638 en test/ y 33/33 en test/core-relay.test.mjs,
HEAD b6d1074, 23 commits, 17 archivos, +2301 / -61.

Los identificadores cambiaron con el rebase. Los dos reviews ya quemados
(review-2d7d17aff0dea5f6 sobre allowlist+deadline, review-8db9ed2d55c71c75 sobre el abort)
apuntan a árboles que ya nadie puede buscar: mismo contenido, otra identidad.

## PRs, en orden, cada uno con base en el anterior

| PR | Tema | Commits | Riesgo |
|---|---|---|---|
| 1 | Issues #38, #41, #40, #39 | 6b89316, 8215d83, cf0d0ed, b3d4b04 | 3 |
| 2 | WARP: readiness y catálogo vacío | d66a1fc, 4f0e439 | 3 |
| 3 | Allowlist MIME: rechazo, deadline, abort | c4a7969, 183d219 | 3 + 4 |
| 4 | Contador de chequeos vencidos | 17cc53c, e29069e | 3 |
| 5 | Docs: propiedad, orden, specs | 856554e, 111c789, e4727ab, 025b3a2, 9d67826, caf539c, 6ad36d6, 938303e, 96d104a | ninguno |
| 6 | Tests: reloj y fixtures de stderr | ebc1f08, b6d1074, e17afde | ninguno |
| 7 | El cierre que rompió la resolución de conflicto | 01171d4 | ninguno |

El PR 7 va aparte a propósito: es un error de posición en la unión aditiva y merece leerse solo.

## Coste de revisión

Los PRs 1 a 4 son los que importan. Los PRs 5 a 7 son documentación y tests, de lectura rápida.
Si hay que mirar una sola cosa, que sea el PR 3: es el único que puede rechazar un request que hoy funciona.
