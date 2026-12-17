# CONTINUE — dev-meshlet-all

Notas para continuar a divisão de `dev-meshlet-all` em PRs em outro computador. Estado em 2026-12-17.

## Estado do branch

- `dev-meshlet-all` = `upstream/dev` (`3fd1b8ca65`, #36027) + o trabalho ainda não publicado. Atualizado com o merge `9fea8986c9`.
- Nos conflitos, o que já entrou no upstream ficou com a versão do upstream: DAG (#36009, opção `dag`, antes `clusterHierarchy`), visibility buffer (#36016) e `impostorBlendNode` (#36026). Ficaram do branch: a primeira fase da oclusão no passe principal (A4), os grupos de LOD (B4) e o instance store compartilhado (B5).
- `createTransitionMask()` agora usa o `createDitherMask( transition, coarse )` do upstream.
- `build/` não está commitado: rode `npm install` e `npm run build` antes de abrir os exemplos.

## Tabela

| Label | Conteúdo | Depende de | PR / estado |
|---|---|---|---|
| — | `RenderTarget.setSize()` só de depth | — | #35993 merged |
| — | `CSMShadowNode.updateFrustums()` antes do init | — | #35994 merged |
| — | `LoadingScreen`: layout simplificado | — | #35995 merged |
| A1 | `WebGPUBackend`: compute chamado durante um render pass (`src`), branch `dev-webgpu-compute-in-render-pass` | — | **#36004 aberto** (r188, sem review) |
| A2 | DAG de meshlets, LOD por região | — | #36009 merged |
| A3 | Clusters visíveis cabem nos buffers da culling (queue budget) | — | #36005 merged |
| A4 | Primeira fase da oclusão no passe principal + prepass desligado no `city`, branch `dev-meshlet-occlusion-reprojection` | A1 | **bloqueado até #36004 entrar** |
| A5 | Visibility buffer: buffers de depth e payload separados | — | #36016 merged |
| B1 | `Attributes`: limpar os update ranges depois do upload inicial (`src`) | — | **a fazer, o próximo** |
| B2 | Correções pequenas do pipeline | — | merged: #35996, #35997, #36002, #36003. O dispose de atributo compartilhado não teve repro no upstream e vai junto com B6 |
| B3 | `ImpostorAtlas.impostorBlendNode` | — | #36026 merged |
| B4 | `THREE.LOD` com níveis `InstancedMesh` por grupo, LOD aninhado | B2 | a fazer |
| B5 | Slots estáveis + instance store compartilhado entre passes | B4 | a fazer |
| B6 | Exemplos `webgpu_meshlets_forest` e `webgpu_meshlets_impostors_dense` | B2–B5 | a fazer |

Também merged no caminho: #36020 (`StackNode`, condições do `ElseIf()`).

Fora da tabela, ainda abertos: #36021 (volumes emissivos, exemplo ao vivo no branch `dev-volumetric-emissive-live2`) e #36036 (`webgpu_sunlit_hall`).

## Próximos passos

1. **B1.** Branch novo de `upstream/dev` com `--no-track`. Mudança: `attribute.clearUpdateRanges()` no ramo de criação de `Attributes.update()` (4 linhas em `src/renderers/common/Attributes.js`). Repro: `examples/webgpu_test_attribute_update_ranges.html` (`?webgl` para o fallback, mostra PASS/FAIL). O texto do PR está pronto em `PR-attribute-update-ranges.md`. Antes de dev o segundo update reenviava 6,4 MB, com o fix reenvia 64 bytes, em WebGPU e no fallback WebGL.
2. **A4**, quando #36004 entrar: atualizar `dev-meshlet-occlusion-reprojection` com o upstream, tirar a parte de `WebGPUBackend` (que já estará no upstream) e publicar.
3. **B4 → B5 → B6**, nessa ordem.

## O que pertence a cada item

| Item | Arquivos |
|---|---|
| A1 | `src/renderers/webgpu/WebGPUBackend.js` |
| A4 | `MeshletDrawingPipeline.js` (`split`, `rescueNodes`, `FIRST_PHASE_ORDER`, `_supportsSplitOcclusion()`), `VisibilityBufferDrawingPipeline.js` (`_supportsSplitOcclusion()` retorna `false`), `webgpu_meshlets_city.html` (prepass) |
| B1 | `src/renderers/common/Attributes.js`, `webgpu_test_attribute_update_ranges.html`, `PR-attribute-update-ranges.md` |
| B4 | `MeshletDrawingPipeline.js` (tabela de ranges: `RANGE_STRIDE`, `addRange`/`getRange`, `_addRanges()`, `levelPosition`/`levelZoom`, `entry.levelTransition`), `webgpu_test_lod_instanced.html`, `webgpu_test_lod_nested.html` |
| B5 | `MeshletDrawingPipeline.js` (`keepSlots`, `DEAD_LEVEL`, `_staticLayouts`, `_getInstanceStore`, `isSameCapture`, `_replayCapture`), `store` em `VisibilityBufferDrawingPipeline.createBatch()`, `webgpu_test_meshlets_static_remove.html` |
| B6 | `webgpu_meshlets_forest.html`, `webgpu_meshlets_impostors_dense.html`, `webgpu_meshlets_impostors.html`, `createTransitionMask()`, `examples/files.json` |

Ficam só locais, fora dos PRs: `webgpu_meshlets_impostors_procthreetree.html` (usa esm.sh), `webgpu_test_meshlets_impostors_api.html`, `webgpu_test_meshlets_visibility_buffer.html`, `webgpu_test_loading_screen.html`, `examples/image.png`, `PR-attribute-update-ranges.md`, este arquivo e `build/`.

## Contexto de B4 e B5

- **B4:** níveis consecutivos que são `InstancedMesh` com `finer.count === k * coarser.count` trocam por grupo: a instância `g` do nível mais grosso e as instâncias `g*k .. g*k+k-1` do mais fino medem a fronteira na instância `g`. A decisão está em `getLevelGroup( finer, coarser )` e é automática; você ainda não confirmou se deve ser automática ou opt-in. Por instância continuam 2 vec4, e a tabela de ranges fica depois dos slots no `levelArray`. Custo medido na culling: 1,385 → 1,379 ms. Em aberto: uma cadeia de 3 níveis instanciados não é limitada entre os grupos do nível mais grosso.
- **B5:** os slots são estáveis (tombstones): remover de um grupo estático caiu de 30–330 ms para ~6 ms. Um instance store por layout é compartilhado entre o passe principal e as cascatas de sombra. As sombras repetem a captura da view (`_replayCapture`). Memória do dense: 1530 → 1342 MB.
- **Migração do dense para a API do pipeline** (`THREE.LOD` + `setImpostor` no lugar de `updatePool`): você escolheu fazer o store compartilhado antes da migração. Em 0,9M árvores sem residência a API custa 10,3 ms de GPU contra 3,2 ms do pool. Com residência na página (`?resident=1` em `webgpu_test_meshlets_impostors_api.html`) fica igual ao pool. Nunca rode a página da API com ≥1,8M sem `resident=1` (passa de 17 GB). A migração ainda não foi feita e espera o seu ok.

## Regras de trabalho

- Branches novos sempre de `upstream/dev` com `--no-track` (`git switch --no-track -c <nome> upstream/dev`) e conferir que `git status -sb` não mostra `...upstream/dev`: um push já caiu direto no dev do mrdoob. Publicar em `origin` (sunag/three.js).
- Não usar `git worktree`.
- Não commitar `build/` nem `docs/` nos PRs.
- Páginas de teste ficam em `examples/` importando `../src`, nunca com variáveis em `window`.
- O GitHub Desktop troca de branch e cria stashes sozinho: conferir branch, status e stash antes de qualquer stash ou troca.

## Verificação feita depois do merge

- ESLint sem erros no pipeline, nos utils e nas páginas de meshlets.
- e2e (`node test/e2e/puppeteer.js --webgpu ...`): falham os mesmos exemplos no `upstream/dev` puro, então não vêm do branch: `webgpu_meshlets` 0,5%, `webgpu_meshlets_ibl` 0,2%, `webgpu_meshlets_materials` 23,4% (dobra animada pelo tempo) e `webgpu_meshlets_impostors` 1,4% no upstream e 1,7% aqui, porque a página tem mudanças do branch. `webgpu_meshlets_impostors_dense` ainda não tem screenshot.
- As páginas só do branch abrem sem erros. O forest e o dense renderizam depois do bake, que leva ~1–2 min em headless.

## Achado pequeno para um PR à parte

No upstream, `MeshletDrawingPipeline._usesMvp()` está entre o JSDoc de `_getMaxBindingSize()` e o próprio método, e `_getMaxBindingSize()` fica sem documentação. Neste branch isso já está corrigido, porque o merge tirou a cópia duplicada.
