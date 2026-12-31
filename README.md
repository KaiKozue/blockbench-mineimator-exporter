# Mine-imator Exporter for Blockbench

A Blockbench plugin that exports `.mimodel` files for Mine-imator, with 3D skin layers, meshes, and bendable arms and legs.

## Install

Works in the [web version](https://web.blockbench.net) and in the desktop app (Blockbench 5 or newer).

1. Download `mineimator_exporter.js` and keep the file name as it is.
2. In Blockbench, open **File > Plugins** and choose **Load Plugin from File**.

Or choose **Load Plugin from URL** and paste this link:

```
https://raw.githubusercontent.com/KaiKozue/blockbench-mineimator-exporter/main/mineimator_exporter.js
```

## Update

Reload the plugin in **File > Plugins**, or install it again.

## Export

Existing models work as they are, whether they use cubes, meshes or both. Meshes do not have to be in a group, can use several textures, and are exported in a plain color if they have no texture. Faces set to "Transparent" are left out.

Choose **File > Export > Export Mine-imator Model**.

- **Web:** you get a `.zip`. Extract it, then open the `.mimodel` in Mine-imator.
- **Desktop:** the textures are saved next to the `.mimodel`.

Keep the texture files in the same folder as the model.

| Setting | What it does |
|---|---|
| 3D pixels | Turns skin layers (hat, jacket, sleeves, pants) into real 3D pixels. Can also include flat cubes. |
| 3D pixel depth | Thickness of those pixels. 0 fills the gap between the layer and the body. |
| Bendable arms and legs | Adds elbows and knees to groups named like an arm or a leg. |
| Mesh detail | Pixels per unit for mesh faces that are not rectangles. |
| Include hidden elements | Blockbench hides skin layers by default, so this is on. |

To override the automatic choices, select a cube (**Mine-imator 3D pixels**) or a group (**Mine-imator bend**) and use the Element panel.

## Limits

`.mimodel` files only support boxes and flat rectangles, so:

- Mesh faces that are not rectangles are drawn onto an extra texture with transparent cutouts. They do not change when you swap skins, and their edges are slightly pixelated.
- Every face that cannot be joined with its neighbors becomes one shape, and Mine-imator draws each shape separately. A 48-sided sphere becomes 1152 shapes. The plugin warns above 1500. That number is an estimate, not a measured limit.
- Smooth shading is not possible, so smooth meshes look flat.
- Meshes on an armature are exported in their resting shape, without the bones.
- Mine-imator bends a limb around its pivot point. If the pivot is far in front of or behind the limb, the exporter moves it to the middle. The look of the model does not change.
- At a bend, Mine-imator stretches the row of pixels next to the joint, also on its own characters. The exported limbs bend like those. In Mine-imator's render settings under **Models and scenery**, **Limb bending style** set to **Realistic** spreads the bend over more pixels.
- Bends are only added to limbs that hang straight down from their pivot point. Rigs with a separate forearm or lower leg group are left as they are.
- Splines, billboards and animations are not exported.

## Test

The test loads the plugin in the Blockbench web app, exports a model and checks the download.

```
git clone -b gh-pages https://github.com/JannisX11/blockbench
(cd blockbench && npm ci --ignore-scripts && npm rebuild esbuild && npm run build-web)
npm install && npx playwright install chromium
npm test
```
