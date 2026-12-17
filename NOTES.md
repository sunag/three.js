# Tropical island — notas de trabalho (draft)

Branch de transporte para continuar em outro PC. **Não é PR.** Antes de abrir PR, remover deste commit:
`NOTES.md`, `examples/_scratch/`, `examples/drive.html`, `examples/image.png`, `examples/models/gltf/free_concept_car_003.glb` (38 MB, licença não verificada).

- Branch original: `tropical-atmosphere-ocean` (commit `14c93fa661`: `webgpu_tropical_island.html`, `jsm/objects/Atmosphere.js`, `OceanMesh.js`).
- Este draft = esse commit + todo o trabalho que estava só no stash do GitHub Desktop (até 2026-12-13).
- `build/` foi descartado (nunca commitar). `examples/webgpu_test_inspector_nested_calls.html` ficou fora (é da branch `dev-inspector-nested-calls`).
- `examples/image.png` = screenshot de referência (time 17.49, sol baixo, Inspector aberto, 76 fps).
- `examples/drive.html` + `examples/_scratch/` (Car, Trails, Spray, Retro, Movie, island*.html…) = versão com carro; `_scratch` está em `.git/info/exclude` aqui, foi adicionado com `-f`.

**Depois do checkout: `npm run build`** (não commitar `build/`). A base tem `ab333641ef` (`ViewportDepthTextureNode`: formato da cópia = formato do depth buffer, 32-bit float com reversed depth). Só existe nesta branch, não em `dev`, e os exemplos importam de `build/`: sem rebuild aparece `copyFramebufferToTexture: Source and destination formats do not match.` Candidato a PR separado.

## Referência visual

- **horizon-drive** (`c:\host\htdocs\horizon-drive`, jogo próprio): é a referência de look. Olhar primeiro lá. `horizon-drive/tropical.html` tinha cáusticas, cor da água, cirrus, cumulus e areia melhores → foram portados.
- mrdoob codevember-2026/10: referência de cáusticas (maiores, aberração cromática).
- github.com/lovisdotio/cloud-lab: **sem LICENSE → só ideias**, nada de código.

## O que existe

### `jsm/objects/Clouds.js` (novo)
- Cumulus = `createCloudDensity` + march do horizon (weather 512² em compute → equalizado na CPU via `getArrayBufferAsync` → DataTexture; detail 32³; march coarse/fine 144 steps; octaves + silver + powder + occlusion; `SUN_GAIN 3.45`; camada 650–1750 m; type 0.95; erosion 0.5; `drift` dá wrap em 192 km).
- Renderizado num **panorama** 2048×512 × `resolution` (largura múltipla de 64) + shadow map 512², refresh em tiles com history buffer (média de marches com jitter).
- `skyColor( dir, showSun, spread )` com mips (reflexos rugosos), `shadowNode`, públicos `drift` / `wind` / `coverage` / `evolution` / `cirrus`.
- Cirrus: `clouds.cirrus` vec3 (0.6, 0.14, 1), textura rg 1024², 8 km, período 36 km.
- `resolution` + `setResolution()` / `getResolution()` (redimensiona StorageTexture, recria history e computes; uniform `_panoramaWidth`). GUI "clouds resolution" [0.5..2]. O exemplo usa **`resolution: 2`** (pedido do usuário).
- `setAzimuthWindow`: texels fora da janela de azimute da vista atualizam em `SLOW_ROUNDS = 4` rodadas (tudo se zenith/nadir visível).
- Refresh pautado por frame time (`_pace` / `_rounds`: um bloco espera rodadas acima de 60 fps). Mudança contínua: compute próprio `_createPanorama( stride )` só com os texels da vez; `_createPanoramas()` retorna `[ all, tile, turn ]`.
- `evolution` (1): as duas octaves de detalhe sobem a 2.4/3.4 m/s (`_rise`, `RISE`), bordas mudam em ~30 s.
- `relief` no termo do sol quando visto de costas pro sol (usa a amostra `above` já existente).
- Shafts: camada limitada a `SHAFT_LINES = 540`; sombra de terra 1× a cada `SHAFT_SHADOW_STRIDE = 4` amostras.
- Fix de flicker do chão (sol baixo, time 17.49): shadow map 512² sobre 16 km = texels de 31 m; march de 12 steps com jitter misturado a 0.5 fazia a areia pular ~11/255. Agora `STEPS 24` + `_shadowBlend 0.15` (std por pixel 4.66 → 0.51).

### `jsm/objects/OceanMesh.js`
- `sunVisibility`, `skyColor( dir, spread )`.
- **Swash** (`ocean.swash` = altura do bore, período, profundidade de quebra; precisa de `seabedHeight`): bores sobem a praia, espuma = renda de buracos redondos (Worley F1, 3 tamanhos) dissolvendo com a idade do bore. Banda estática antiga removida; `foam` agora é vec2.
- **Cáusticas** = `OceanCaustics` portado de `horizon-drive/src/ocean/CausticMap.js` (grid forward-traced, 3 camadas de profundidade rgb, Wallace 2016). Histórico: Hessiano FFT (`1/det`) → "pequeno / baixa resolução" → ondas analíticas → "animação não natural" → port do horizon. Uniform `caustics` antigo removido.
- Ótica da água no exemplo: absorption 0.38/0.068/0.017, scattering 0.0035/0.0075/0.026 (= horizon BLUE_V2).
- **Perf**: antes havia 14 cópias de framebuffer por frame (`ViewportSharedTextureNode.updateReference()` retorna `this`, cada `.sample()` clonado copia de novo; com MSAA cada cópia fecha o pass e resolve todos os MRT). Agora um único `viewportSharedTexture( uv )` e os taps leem `texture( sceneCopy.value, uv )`. Scene 4.0 → 1.6 ms.
  - **Candidato a PR separado no core**: `updateReference()` retornar `this.getBase()` (como o depth node já deduplica).
- SSR `quality = min( 540 / height, 0.5 )` em `update()`, `blurQuality = 1`.

### `jsm/objects/Atmosphere.js`
- Mudanças junto com o resto (sky-view, moon sky-view, aerial perspective; noite / adaptação do olho).

### `jsm/tsl/display/AutoExposureNode.js` (novo)

### `webgpu_tropical_island.html`
- Areia **baked uma vez** (`createSandCompute`: pintor sandGrains do horizon → albedo 1024² + StorageTextures de gradiente de relevo, tile 3 m, mipmaps). Cor (0.76, 0.73, 0.64), wet roughness 0.2, filme molhado só no alcance do swash (~0.3 m). Ripples de areia removidos.
- Ruído do terreno baked num 1024² rgba16f que tiles (`createNoiseCompute`, crossfade no período com pesos que mantêm variância): eram 4 mx noises = 0.8 ms em 4K.
- **Sem MSAA → FXAA** (aceito pelo usuário): FXAA depois da gradação, dentro de um `If` só onde a profundidade reversa dobra (segunda diferença > `EDGE_BEND` × depth). FXAA simples apagava as estrelas. MSAA custava 4.2 ms em 4K com 3 MRT rgba16f.
- `sceneColor = Fn( () => litScene() )()` (não RTT); shafts sem `convertToTexture` (3 passes full-res → 1).
- Bloom com resolution scale `min( 540 / height, 0.5 )`.
- Dither de saída ±0.5/255 com `interleavedGradientNoise( screenCoordinate )` (banding no céu do entardecer).
- Controles: PointerLockControls + WASD / QE / Shift / roda do mouse. `clouds.drift` inicial (9000, -3000) = praia ensolarada.

## Resultados (RTX 4070, headless, vsync off, time 17.49)

| | antes | depois |
|---|---|---|
| clouds scale 2, 2146×1025 | 8.39 ms | 4.73 ms |
| clouds scale 1, 2146×1025 | 7.37 ms | 3.96 ms |
| 4K vista do sol | 13.5 ms | 6.3 ms |
| 4K vista padrão | 17.2 ms | 7.7 ms |
| 1080p | 5.5–6.1 ms | 3.3–3.7 ms |
| mudança contínua de nuvens 4K / 1080p | 10.0 / 5.6 ms | 8.8 / 4.2 ms |

Panorama tile em scale 2: 1.8 → 1.0 ms (0.65 ms a 120 fps). Primeiro frame de uma mudança ainda é um march duplo completo (~26 ms em scale 2).

## Rejeitado (medido, sem ganho)
- Clipmap/slivers do oceano como custo do Scene pass.
- SSR em meia resolução (blocado), menos steps de SSR, binaryRefine.
- Céu desenhado depois dos opacos; panorama sem mips; shafts com 24 steps; panorama mip 2; entrada do FXAA em 8 bits.
- **Light cache estilo cloud-lab**: a parte que ele substituiria é ~12 % do march do sol (≤0.05 ms idle). Não construído; fica em aberto como feature de *look* (sombra nuvem-sobre-nuvem, cone AO, bounce). `MARCH_STEPS 72` não muda nada.

## Pendências
- Regenerar `examples/screenshots/webgpu_tropical_island.jpg` (está velho).
- Rodar ESLint (aqui `node_modules` estava vazio, nunca rodou).
- `drive.html` carrega sem erros, mas fica em clouds scale 1 e não tem controle de resolução.
- Não feito: formas por gênero / bigorna (camada tem só 1100 m), voar por dentro das nuvens (near field), nuvens screen-space via RTT (só proposto).
- Toggles SSAO/SSGI ainda causam rebuild.
- Shafts aparecem sobre o céu no island e no drive (mesmo `shaftsNode`).
- PR separado: fix do `ViewportSharedTextureNode` no core (ver OceanMesh).

## Como medir (armadilhas)
- O tempo por pass do Inspector **subestima** (tile 0.55 medido vs ~0.95 real). A verdade é o intervalo entre frames com vsync off (é GPU-bound; 2 ms de spin na CPU não muda nada). Medir ≥ 5 s; ruído ±0.3 ms.
- Chrome: `--enable-webgpu-developer-features --disable-gpu-vsync --disable-frame-rate-limit`.
- Para atribuir custo a objetos: `outputNode = saída do scene pass` com os updates desligados.
- Capturas com relógio congelado: fixar `ocean.waves.time` e `ocean._swashClock`, senão diffs são ruído de onda. Auto exposure depende do tempo real antes do freeze; algumas capturas saem com exposição clara aleatória (média 121 vs 101): conferir a média antes de comparar; `WAIT=9000` ajuda.
- Boas poses: `?time=17.49` (sol baixo, flicker); `time=14&looky=6&az=120&fov=30` = cumulus com luz frontal; `DRIFT=12000,-3000` põe uma borda de sombra de nuvem na areia.
- Hooks de harness (`window.app`, `__bench`) **só em cópias temporárias**, nunca no exemplo.
- Os scripts de harness (prof.mjs, island.mjs, cont2.mjs, evo.mjs, …) estavam no scratchpad temporário do Claude neste PC e **não vieram junto**; recriar se precisar (puppeteer-core + página temporária que importa `../src`).
