/**
 * Mine-imator Exporter for Blockbench
 * Exports .mimodel files, including 3D skin layers and free-form meshes.
 *
 * .mimodel only knows two shapes: textured boxes ("block") and textured rectangles ("plane").
 *  - Box UV cubes become blocks, all other cubes become one plane per face.
 *  - 3D skin layers become planes with "3d": true. Mine-imator extrudes their pixels itself, so they follow skin changes.
 *  - Rectangular mesh faces become planes that use the original texture.
 *  - Other mesh faces (triangles, trapezoids, stretched UVs...) are drawn onto an extra texture and become
 *    planes whose transparent pixels cut out the shape.
 */
(function() {

const PLUGIN_ID = 'mineimator_exporter';
const MAX_PAGE = 4096;
// Faces that would need more pixels than this get fewer pixels per unit
const MAX_FACE_PIXELS = 1024 * 1024;
const FACES = ['north', 'east', 'south', 'west', 'up', 'down'];
const EPS = 1e-4;

let action, codec;
let properties = [];
let last_options = {layers: 'auto', thickness: 0, detail: 16, bends: true, hidden: true};

// ---------------------------------------------------------------- Math

const sub = (a, b) => [a[0]-b[0], a[1]-b[1], a[2]-b[2]];
const add = (a, b) => [a[0]+b[0], a[1]+b[1], a[2]+b[2]];
const mul = (a, s) => [a[0]*s, a[1]*s, a[2]*s];
const dot = (a, b) => a[0]*b[0] + a[1]*b[1] + a[2]*b[2];
const cross = (a, b) => [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]];
const len = a => Math.sqrt(dot(a, a));
const norm = a => mul(a, 1 / (len(a) || 1));
const near = (a, b, e = EPS) => Math.abs(a - b) < e;
const round = (n, d = 5) => {
	let r = Math.round(n * 10**d) / 10**d;
	return r === 0 ? 0 : r;
};
const roundAll = (a, d) => a.map(n => round(n, d));

// Blockbench models face north, Mine-imator characters face south: turn everything 180 degrees around Y
const turn = a => [-a[0], a[1], -a[2]];

// Blockbench does not use the same rotation order for all elements (meshes: XYZ, cubes and groups: usually ZYX)
function turnedRotation(node) {
	let rotation = node.rotation || [0, 0, 0];
	let euler = new THREE.Euler(
		THREE.MathUtils.degToRad(rotation[0]), THREE.MathUtils.degToRad(rotation[1]), THREE.MathUtils.degToRad(rotation[2]),
		node.mesh?.rotation?.order || Format.euler_order || 'ZYX'
	);
	let half_turn = new THREE.Matrix4().makeRotationY(Math.PI);
	return new THREE.Matrix4().makeRotationFromEuler(euler).premultiply(half_turn).multiply(half_turn);
}
// Mine-imator applies rotations in the order Z, X, Y
function toAngles(matrix) {
	let e = new THREE.Euler().setFromRotationMatrix(matrix, 'YXZ');
	return roundAll([e.x, e.y, e.z].map(r => THREE.MathUtils.radToDeg(r)), 4);
}
const applyMatrix = (matrix, p) => new THREE.Vector3(...p).applyMatrix4(matrix).toArray();
const hasRotation = angles => angles.some(a => a !== 0);

// Position as a function of UV: P = A*u + B*v + C
function solveAffine(points, uvs) {
	let e1 = sub(points[1], points[0]), e2 = sub(points[2], points[0]);
	let u1 = uvs[1][0]-uvs[0][0], v1 = uvs[1][1]-uvs[0][1];
	let u2 = uvs[2][0]-uvs[0][0], v2 = uvs[2][1]-uvs[0][1];
	let det = u1*v2 - u2*v1;
	if (Math.abs(det) < 1e-7) return null;
	let A = mul(sub(mul(e1, v2), mul(e2, v1)), 1/det);
	let B = mul(sub(mul(e2, u1), mul(e1, u2)), 1/det);
	let C = sub(points[0], add(mul(A, uvs[0][0]), mul(B, uvs[0][1])));
	return {A, B, C};
}
function isOrthogonal({A, B}) {
	let la = len(A), lb = len(B);
	return la > 1e-6 && lb > 1e-6 && Math.abs(dot(A, B)) / (la*lb) < 1e-3;
}

// ---------------------------------------------------------------- Bends

// Splits names like "LeftArm", "left_arm" or "Right Leg 2" into words
const words = name => (name || '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/);
const LOWER_LIMB = ['lower', 'fore', 'forearm', 'elbow', 'knee', 'shin', 'calf'];

function limbType(group) {
	let setting = group.mineimator_bend || 'auto';
	if (setting != 'auto') return setting == 'off' ? null : setting;
	let list = words(group.name);
	if (list.some(w => w == 'upper' || LOWER_LIMB.includes(w))) return null;
	// Rigs that already have a separate lower arm or leg do not need a bend
	let separate = nodes => (nodes || []).some(node => node instanceof Group
		&& (words(node.name).some(w => LOWER_LIMB.includes(w)) || separate(node.children)));
	if (separate(group.children)) return null;
	if (list.some(w => w == 'arm' || w == 'arms')) return 'elbow';
	if (list.some(w => w == 'leg' || w == 'legs')) return 'knee';
	return null;
}

// ---------------------------------------------------------------- Textures

function safeName(name) {
	return (name || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim();
}

class TextureSet {
	constructor(model_name, taken_paths = []) {
		this.model_name = model_name;
		this.entries = new Map();
		this.names = new Set();
		this.taken = new Set(taken_paths.map(n => n.toLowerCase()));
	}
	uniqueName(base) {
		base = safeName(base.replace(/\.(png|jpe?g|tga)$/i, '')) || 'texture';
		if (!base.toLowerCase().startsWith(this.model_name.toLowerCase() + '_')) base = this.model_name + '_' + base;
		let name = base + '.png', i = 2;
		while (this.names.has(name.toLowerCase()) || this.taken.has(name.toLowerCase())) name = `${base}_${i++}.png`;
		this.names.add(name.toLowerCase());
		return name;
	}
	// Elements without a texture get a plain texture in the color that Blockbench shows them in
	get(tex, color = 0) {
		let key = tex ? tex.uuid : 'blank_' + color;
		if (this.entries.has(key)) return this.entries.get(key);
		let entry;
		if (tex) {
			let uv_size = [tex.getUVWidth() || 16, tex.getUVHeight() || 16];
			entry = {
				key, tex, uv_size,
				wrap: tex.wrap_mode || 'limited',
				name: this.uniqueName(tex.name || 'texture'),
				canvas: this.copyTexture(tex, uv_size)
			};
		} else {
			let canvas = document.createElement('canvas');
			canvas.width = canvas.height = 16;
			let ctx = canvas.getContext('2d');
			ctx.fillStyle = (typeof markerColors != 'undefined' && markerColors[color % markerColors.length]?.pastel) || '#c8ccd4';
			ctx.fillRect(0, 0, 16, 16);
			let side = Math.max(16, Project.texture_width || 16, Project.texture_height || 16);
			entry = {key, blank: true, uv_size: [side, side], wrap: 'clamp', name: this.uniqueName('blank'), canvas};
		}
		// Texture pixels per UV unit
		entry.density = [entry.canvas.width / entry.uv_size[0], entry.canvas.height / entry.uv_size[1]];
		this.entries.set(key, entry);
		return entry;
	}
	copyTexture(tex, uv_size) {
		let source = tex.canvas && tex.canvas.width ? tex.canvas : tex.img;
		let width = tex.width || source.width;
		// Animated textures: Mine-imator models have no flipbooks, so use the first frame
		let height = Math.round(tex.display_height || tex.height || source.height);
		let sx = width / uv_size[0], sy = height / uv_size[1];
		let canvas = document.createElement('canvas');
		if (Math.abs(sx / sy - 1) < 0.001) {
			canvas.width = width;
			canvas.height = height;
		} else {
			// Mine-imator expects the same resolution on both axes
			let scale = Math.max(1, Math.ceil(Math.max(sx, sy)));
			canvas.width = uv_size[0] * scale;
			canvas.height = uv_size[1] * scale;
		}
		let ctx = canvas.getContext('2d', {willReadFrequently: true});
		ctx.imageSmoothingEnabled = false;
		ctx.drawImage(source, 0, 0, width, height, 0, 0, canvas.width, canvas.height);
		return canvas;
	}
	pixels(entry) {
		if (!entry.pixels) {
			entry.pixels = entry.canvas.getContext('2d').getImageData(0, 0, entry.canvas.width, entry.canvas.height);
		}
		return entry.pixels;
	}
	sample(entry, u, v) {
		let {width, height, data} = this.pixels(entry);
		let x = Math.floor(u * entry.density[0]), y = Math.floor(v * entry.density[1]);
		if (entry.wrap == 'repeat') {
			x = ((x % width) + width) % width;
			y = ((y % height) + height) % height;
		} else if (entry.wrap == 'limited' && (x < 0 || y < 0 || x >= width || y >= height)) {
			return [0, 0, 0, 0];
		} else {
			x = Math.min(Math.max(x, 0), width - 1);
			y = Math.min(Math.max(y, 0), height - 1);
		}
		let i = (y * width + x) * 4;
		return [data[i], data[i+1], data[i+2], data[i+3]];
	}
	isOpaque(entry, uvs) {
		if (entry.blank) return true;
		let {width, height, data} = this.pixels(entry);
		let range = (axis, density, size) => {
			let list = uvs.map(uv => uv[axis] * density);
			return [Math.max(0, Math.floor(Math.min(...list) + 0.01)), Math.min(size, Math.ceil(Math.max(...list) - 0.01))];
		};
		let [x0, x1] = range(0, entry.density[0], width), [y0, y1] = range(1, entry.density[1], height);
		for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
			if (data[(y * width + x) * 4 + 3] < 250) return false;
		}
		return true;
	}
	contains(entry, u0, v0, u1, v1) {
		return u0 > -EPS && v0 > -EPS && u1 < entry.uv_size[0] + EPS && v1 < entry.uv_size[1] + EPS;
	}
}

// ---------------------------------------------------------------- Baking of faces that are not rectangles

class Baker {
	constructor(textures, detail) {
		this.textures = textures;
		this.detail = detail;
		this.patches = [];
	}
	// tris: [{p: [3 points], uv: [3 uvs], entry, affine}], all on one plane
	add(tris, normal, shape, place, up, two_sided) {
		// Two sided patches get a mirrored copy on their right, which is where a block looks for the texture of its back
		this.patches.push({tris, normal, shape, place, up, copies: two_sided ? 2 : 1});
	}
	layout(patch, detail, max_density) {
		let {tris, normal: N} = patch;
		let largest = tris[0], largest_area = -1;
		for (let tri of tris) {
			let area = len(cross(sub(tri.p[1], tri.p[0]), sub(tri.p[2], tri.p[0])));
			if (area > largest_area) {
				largest_area = area;
				largest = tri;
			}
		}
		let points = tris.flatMap(t => t.p);
		// Do not lose the detail of high resolution textures
		let native = 0, total_area = 0;
		for (let {p, entry, affine} of tris) {
			let area = len(cross(sub(p[1], p[0]), sub(p[2], p[0])));
			total_area += area;
			if (entry.blank || !affine) continue;
			// Texture pixels per unit in the direction where they are the smallest
			let a = mul(affine.A, 1/entry.density[0]), b = mul(affine.B, 1/entry.density[1]);
			let aa = dot(a, a), bb = dot(b, b), ab = dot(a, b);
			let smallest = Math.sqrt(Math.max(0, (aa + bb - Math.hypot(aa - bb, 2*ab)) / 2));
			native = Math.max(native, 1 / Math.max(smallest, 1e-3));
		}
		detail = Math.min(detail, Math.sqrt(MAX_FACE_PIXELS / Math.max(total_area, 1e-6)));
		let density = Math.min(max_density, Math.max(detail, native));
		let X, Y, dx, dy, phase;
		let affine = largest.affine;
		if (affine && isOrthogonal(affine)) {
			// Keep the baked pixels on the grid of the original ones
			X = norm(affine.A);
			Y = cross(N, X);
			let pixel = [largest.entry.density[0] / len(affine.A), largest.entry.density[1] / len(affine.B)];
			dx = pixel[0] * Math.max(1, Math.ceil(detail / pixel[0] - 0.01));
			dy = pixel[1] * Math.max(1, Math.ceil(detail / pixel[1] - 0.01));
			phase = [dot(affine.C, X) * dx, dot(affine.C, Y) * dy];
		}
		let bounds = () => {
			let xs = points.map(p => dot(p, X)), ys = points.map(p => dot(p, Y));
			return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
		};
		// Bending happens along the height of a plane, so planes in bending limbs have to stand upright
		let upright = patch.up && Math.abs(dot(patch.up, N)) < 0.8 && norm(cross(patch.up, N));
		if (upright && !(X && Y && dot(Y, cross(N, upright)) > 0.95 && dx <= max_density && dy <= max_density)) {
			X = upright;
			Y = cross(N, X);
			dx = dy = density;
			let b = bounds();
			phase = [b[0]*dx, b[1]*dy];
		} else if (!X || dx > max_density || dy > max_density) {
			let best = Infinity, best_X;
			for (let tri of tris) for (let i = 0; i < 3; i++) {
				let edge = sub(tri.p[(i+1)%3], tri.p[i]);
				if (len(edge) < 1e-6) continue;
				X = norm(edge);
				Y = cross(N, X);
				let b = bounds();
				let area = (b[2]-b[0]) * (b[3]-b[1]);
				if (area < best - 1e-6) {
					best = area;
					best_X = X;
				}
			}
			X = best_X;
			Y = cross(N, X);
			dx = dy = density;
			let b = bounds();
			phase = [b[0]*dx, b[1]*dy];
		}
		let b = bounds();
		let limit = Math.max((b[2]-b[0]) * dx * patch.copies, (b[3]-b[1]) * dy) / (MAX_PAGE - 8);
		if (limit > 1) {
			dx /= limit;
			dy /= limit;
			phase = [b[0]*dx, b[1]*dy];
		}
		let grid = (value, off, fn) => fn(value - off) + off;
		let x0 = grid(b[0]*dx + 0.02, phase[0], Math.floor), x1 = grid(b[2]*dx - 0.02, phase[0], Math.ceil);
		let y0 = grid(b[1]*dy + 0.02, phase[1], Math.floor), y1 = grid(b[3]*dy - 0.02, phase[1], Math.ceil);
		Object.assign(patch, {
			X, Y, dx, dy, x0, y1,
			w: Math.max(1, Math.round(x1 - x0)),
			h: Math.max(1, Math.round(y1 - y0))
		});
	}
	pack(patches, size) {
		let left = [], x = 0, y = 0, row = 0;
		for (let patch of patches) {
			let width = patch.w * patch.copies;
			if (x + width > size) {
				x = 0;
				y += row + 1;
				row = 0;
			}
			if (width > size || y + patch.h > size) {
				left.push(patch);
				continue;
			}
			patch.x = x;
			patch.y = y;
			x += width + 1;
			row = Math.max(row, patch.h);
		}
		return left;
	}
	finish() {
		let {patches, textures} = this;
		if (!patches.length) return;
		let detail = this.detail;
		for (;;) {
			patches.forEach(p => this.layout(p, detail, detail * 4));
			let area = patches.reduce((sum, p) => sum + (p.w * p.copies + 1) * (p.h+1), 0);
			if (area < MAX_PAGE * MAX_PAGE * 0.8 || detail <= 2) break;
			detail /= 2;
		}
		this.used_detail = detail;
		let rest = patches.slice().sort((a, b) => b.h - a.h || b.w - a.w);
		while (rest.length) {
			let size = 16, left;
			for (;; size *= 2) {
				left = this.pack(rest, size);
				if (!left.length || size >= MAX_PAGE) break;
			}
			let placed = rest.filter(p => !left.includes(p));
			this.drawPage(placed, size);
			rest = left;
		}
	}
	drawPage(patches, size) {
		let canvas = document.createElement('canvas');
		canvas.width = canvas.height = size;
		let ctx = canvas.getContext('2d');
		let image = ctx.createImageData(size, size);
		let entry = {
			key: 'baked_' + this.textures.entries.size, baked: true, canvas, wrap: 'clamp',
			uv_size: [size, size], density: [1, 1], name: this.textures.uniqueName('mesh')
		};
		this.textures.entries.set(entry.key, entry);
		for (let patch of patches) {
			this.draw(patch, image);
			let {X, Y, dx, dy, x0, y1, normal} = patch;
			let depth = dot(patch.tris[0].p[0], normal);
			let A = mul(X, 1/dx), B = mul(Y, -1/dy);
			let C = add(mul(normal, depth), add(mul(X, (x0 - patch.x) / dx), mul(Y, (y1 + patch.y) / dy)));
			patch.place(patch.shape, {
				A, B, C, normal, entry,
				rect: [patch.x, patch.y, patch.x + patch.w, patch.y + patch.h]
			});
		}
		ctx.putImageData(image, 0, 0);
	}
	draw(patch, image) {
		let {X, Y, dx, dy, x0, y1, w, h} = patch;
		let best = new Float32Array(w * h).fill(Infinity);
		for (let tri of patch.tris) {
			let t = tri.p.map(p => [dot(p, X)*dx - x0, y1 - dot(p, Y)*dy]);
			let area = (t[1][0]-t[0][0])*(t[2][1]-t[0][1]) - (t[2][0]-t[0][0])*(t[1][1]-t[0][1]);
			if (Math.abs(area) < 1e-9) continue;
			let sign = Math.sign(area);
			let edges = [0, 1, 2].map(i => {
				let a = t[i], b = t[(i+1)%3];
				let ex = b[0]-a[0], ey = b[1]-a[1], l = Math.hypot(ex, ey) || 1;
				// Inward normal
				let nx = -ey/l*sign, ny = ex/l*sign;
				return {a, ex, ey, l, nx, ny, reach: 0.48 * (Math.abs(nx) + Math.abs(ny))};
			});
			let min_x = Math.max(0, Math.floor(Math.min(...t.map(p => p[0])) + 0.02));
			let max_x = Math.min(w, Math.ceil(Math.max(...t.map(p => p[0])) - 0.02));
			let min_y = Math.max(0, Math.floor(Math.min(...t.map(p => p[1])) + 0.02));
			let max_y = Math.min(h, Math.ceil(Math.max(...t.map(p => p[1])) - 0.02));
			for (let y = min_y; y < Math.max(max_y, min_y + 1) && y < h; y++) {
				for (let x = min_x; x < Math.max(max_x, min_x + 1) && x < w; x++) {
					let px = x + 0.5, py = y + 0.5;
					// Every pixel touched by the triangle is filled, so that neighboring faces leave no gaps
					let inside = true, touched = true;
					for (let e of edges) {
						let d = (px - e.a[0]) * e.nx + (py - e.a[1]) * e.ny;
						if (d < 0) inside = false;
						if (d <= -e.reach) {
							touched = false;
							break;
						}
					}
					if (!touched) continue;
					let distance = 0;
					if (!inside) {
						distance = Infinity;
						let cx, cy;
						for (let e of edges) {
							let f = Math.min(1, Math.max(0, ((px-e.a[0])*e.ex + (py-e.a[1])*e.ey) / (e.l*e.l)));
							let qx = e.a[0] + e.ex*f, qy = e.a[1] + e.ey*f;
							let d = Math.hypot(px-qx, py-qy);
							if (d < distance) {
								distance = d;
								cx = qx;
								cy = qy;
							}
						}
						px = cx;
						py = cy;
					}
					if (distance >= best[y*w + x]) continue;
					best[y*w + x] = distance;
					let b1 = ((px-t[0][0])*(t[2][1]-t[0][1]) - (t[2][0]-t[0][0])*(py-t[0][1])) / area;
					let b2 = ((t[1][0]-t[0][0])*(py-t[0][1]) - (px-t[0][0])*(t[1][1]-t[0][1])) / area;
					// Pull slightly inwards so that edges do not pick up the neighboring texture pixel
					b1 += (1/3 - b1) * 0.001;
					b2 += (1/3 - b2) * 0.001;
					let b0 = 1 - b1 - b2;
					let color = this.textures.sample(tri.entry,
						tri.uv[0][0]*b0 + tri.uv[1][0]*b1 + tri.uv[2][0]*b2,
						tri.uv[0][1]*b0 + tri.uv[1][1]*b1 + tri.uv[2][1]*b2
					);
					image.data.set(color, ((patch.y + y) * image.width + patch.x + x) * 4);
					if (patch.copies == 2) image.data.set(color, ((patch.y + y) * image.width + patch.x + w*2 - 1 - x) * 4);
				}
			}
		}
	}
}

// ---------------------------------------------------------------- Builder

class Builder {
	constructor(name, options, taken_names) {
		this.options = Object.assign({}, last_options, options);
		this.name = safeName(name) || 'model';
		this.textures = new TextureSet(this.name, taken_names);
		this.baker = new Baker(this.textures, Math.min(64, Math.max(1, Number(this.options.detail) || 16)));
		this.part_names = new Set();
		this.shapes = [];
		this.skipped = {};
		this.stats = {parts: 0, blocks: 0, planes: 0, planes_3d: 0, baked: 0, bends: 0};
		this.warnings = [];
		this.flat_layers = [];
		this.missing_textures = 0;
		this.transparent_faces = 0;
		this.smooth_meshes = 0;
		this.has_armature = false;
		this.no_bend = [];
	}
	build() {
		let model = {name: this.name, texture: '', texture_size: [16, 16], parts: []};
		let offset = Format.centered_grid ? [0, 0, 0] : [8, 0, 8];
		this.exportChildren(Outliner.root, null, model, offset);
		this.baker.finish();

		// Default texture: the one that is replaced when choosing another skin in Mine-imator
		let counts = new Map();
		for (let {entry} of this.shapes) {
			if (!entry.baked && !entry.blank) counts.set(entry, (counts.get(entry) || 0) + 1);
		}
		let main = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]
			|| [...this.textures.entries.values()].find(entry => entry.tex)
			|| this.shapes[0]?.entry
			|| this.textures.get(Texture.getDefault());
		model.texture = main.name;
		model.texture_size = main.uv_size.slice();
		for (let {shape, entry} of this.shapes) {
			if (entry === main) continue;
			shape.texture = entry.name;
			shape.texture_size = entry.uv_size.slice();
		}
		if (this.isPlayer(main)) model.player_skin = true;

		this.collectWarnings();
		return {
			model,
			textures: [...this.textures.entries.values()].map(({name, canvas}) => ({name, canvas})),
			stats: this.stats,
			warnings: this.warnings
		};
	}
	isPlayer(entry) {
		if (entry.uv_size[0] != 64 || entry.uv_size[1] != 64) return false;
		// Characters in other formats count as well if their face is where it is on a Minecraft skin
		let skin_head = cube => cube.box_uv
			? cube.uv_offset.every(n => n == 0) && [0, 1, 2].every(i => near(cube.to[i] - cube.from[i], 8))
			: [8, 8, 16, 16].every((n, i) => near(cube.faces.north.uv[i], n));
		if (Format.id != 'skin' && !Cube.all.some(skin_head)) return false;
		return ['head', 'arm', 'leg'].every(part => [...this.part_names].some(name => name.toLowerCase().includes(part)));
	}
	collectWarnings() {
		let {stats, warnings} = this;
		let shapes = stats.blocks + stats.planes + stats.planes_3d;
		if (stats.baked) {
			warnings.push(`${stats.baked} mesh surface(s) are not plain rectangles, so they were drawn onto an extra texture (${[...this.textures.entries.values()].filter(e => e.baked).map(e => e.name).join(', ')}). They do not change when you pick another skin in Mine-imator.`);
		}
		if (this.baker.used_detail < this.baker.detail) {
			warnings.push(`Mesh detail was lowered to ${this.baker.used_detail} pixels per unit to fit the texture size limit.`);
		}
		if (shapes > 1500) warnings.push(`The model has ${shapes} shapes, and Mine-imator draws each one separately, which can be slow. A mesh with fewer faces will help.`);
		if (this.missing_textures) warnings.push(`${this.missing_textures} face(s) have no texture and were exported in a plain color.`);
		if (this.flat_layers.length) warnings.push(`These cubes could not be made 3D because their UVs are not whole pixels: ${this.flat_layers.join(', ')}.`);
		if (this.transparent_faces) warnings.push(`${this.transparent_faces} mesh face(s) are set to "Transparent" and were left out.`);
		if (this.smooth_meshes) warnings.push('Smooth shading is not possible in Mine-imator models, so the faces of smooth meshes look flat.');
		if (this.has_armature) warnings.push('Meshes on an armature were exported in their resting shape, without the armature bones.');
		if (!shapes) warnings.unshift('The model is empty: there was nothing to export.');
		let skipped = Object.keys(this.skipped).map(type => `${this.skipped[type]} ${type}`);
		if (this.no_bend.length) warnings.push(`No bend was added to ${this.no_bend.join(', ')}, because the limb does not hang straight down from its pivot point.`);
		if (skipped.length) warnings.push(`Not exported, because Mine-imator models have no equivalent: ${skipped.join(', ')}.`);
		if (Format.id == 'skin' && Project.skin_pose && Project.skin_pose != 'none') {
			warnings.push('The current skin pose was exported as the resting pose. Set the pose to "None" before exporting for a neutral model.');
		}
	}
	makePart(name, position) {
		name = (name || 'part').trim() || 'part';
		// Mine-imator refuses models with duplicate part names
		let unique = name, i = 2;
		while (this.part_names.has(unique)) unique = `${name} ${i++}`;
		this.part_names.add(unique);
		this.stats.parts++;
		return {name: unique, position: roundAll(position)};
	}
	isExported(node) {
		if (node.export === false) return false;
		return this.options.hidden || node.visibility !== false;
	}
	// Height range, width and depth of the elements directly inside a group, relative to an origin
	// With a height, also returns the front and back of the limb at that height
	limbBounds(group, origin, height) {
		let min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
		let front = Infinity, back = -Infinity;
		for (let node of group.children || []) {
			let points, edges = [];
			if (!(node instanceof Cube || node instanceof Mesh) || !this.isExported(node)) continue;
			if (node instanceof Cube) {
				points = [];
				for (let i = 0; i < 8; i++) {
					points.push([0, 1, 2].map(axis => (i >> axis & 1 ? node.to : node.from)[axis] - node.origin[axis]));
					for (let bit of [1, 2, 4]) if (!(i & bit)) edges.push([i, i | bit]);
				}
			} else {
				let keys = Object.keys(node.vertices);
				points = keys.map(key => node.vertices[key]);
				for (let fkey in node.faces) {
					let corners = node.faces[fkey].vertices.map(key => keys.indexOf(key)).filter(i => i != -1);
					corners.forEach((a, i) => corners.slice(i + 1).forEach(b => edges.push([a, b])));
				}
			}
			let matrix = turnedRotation(node);
			points = points.map(point => add(applyMatrix(matrix, turn(point)), turn(sub(node.origin, origin))));
			if (height !== undefined) for (let [i, j] of edges) {
				let a = points[i], b = points[j];
				if ((a[1] - height) * (b[1] - height) >= 0) continue;
				let z = a[2] + (b[2] - a[2]) * (height - a[1]) / (b[1] - a[1]);
				front = Math.min(front, z);
				back = Math.max(back, z);
			}
			for (let p of points) {
				for (let i = 0; i < 3; i++) {
					min[i] = Math.min(min[i], p[i]);
					max[i] = Math.max(max[i], p[i]);
				}
			}
		}
		return max[1] >= min[1] ? {min, max, front, back} : null;
	}
	// parent: {offset, origin} of a bending parent part
	setupBend(group, part, origin, parent, parent_origin) {
		if (!this.options.bends) return;
		let bounds = this.limbBounds(group, origin);
		if (parent) {
			let offset = parent.offset + parent.origin[1] - origin[1];
			let straight = !part.rotation;
			if (straight && bounds && bounds.min[1] < offset - 0.5 && bounds.max[1] > offset + 0.5) {
				// For example a sleeve in a group of its own: bends together with the arm
				part.lock_bend = false;
				part.bend = Object.assign({}, parent.bend, {offset: round(offset), inherit_bend: true});
				return {offset, origin, bend: part.bend};
			}
			let height = bounds ? (bounds.min[1] + bounds.max[1]) / 2 : 0;
			if (height > offset) part.lock_bend = false;
			return;
		}
		let type = limbType(group);
		if (!type || !bounds) return;
		let {min, max} = bounds;
		let height = max[1] - min[1];
		if (height < 1.5 * Math.max(max[0] - min[0], max[2] - min[2]) || max[1] < -height/4 || min[1] > -height/2) {
			this.no_bend.push(group.name);
			return;
		}
		// Same values as the characters that come with Mine-imator
		let offset = round((min[1] + max[1]) / 2);
		part.bend = {offset, end_offset: round(offset - min[1]), part: 'lower', axis: 'x', direction_min: 0};
		if (type == 'elbow') part.bend.invert = true;
		this.stats.bends++;
		// Mine-imator bends around the pivot point. If that is not in the middle of the limb, the limb would be
		// torn apart, so move the pivot point to the front or back. The model itself stays where it is.
		let {front, back} = this.limbBounds(group, origin, offset);
		if (!(back >= front)) [front, back] = [min[2], max[2]];
		let shift = (front + back) / 2;
		// Pivot points near the middle are left alone, because parts like straps or toes can throw off the measurement
		if (Math.abs(shift) > Math.max(0.05, (back - front) * 0.2)) {
			let moved = [0, 0, shift];
			if (part.rotation) moved = applyMatrix(turnedRotation(group), moved);
			part.position = roundAll(add(turn(sub(origin, parent_origin)), moved));
			origin[2] -= shift;
		}
		return {offset, origin, bend: part.bend};
	}
	exportChildren(nodes, parent_part, model, parent_origin, parent_bend) {
		let target = parent_part || model;
		let loose_part;
		for (let node of nodes) {
			if (!node || typeof node == 'string') continue;
			let is_mesh = node instanceof Mesh;
			let is_container = node instanceof Group || node.type == 'armature';
			if (node.type == 'armature') this.has_armature = true;
			if (is_container) {
				// The visibility of a group is controlled through its elements
				if (node.export === false) continue;
				let origin = (node.origin || [0, 0, 0]).slice();
				let part = this.makePart(node.name, turn(sub(origin, parent_origin)));
				if (node.rotation && (Format.bone_rig || node.type == 'armature')) {
					let angles = toAngles(turnedRotation(node));
					if (hasRotation(angles)) part.rotation = angles;
				}
				target.parts = target.parts || [];
				target.parts.push(part);
				let bend = node instanceof Group ? this.setupBend(node, part, origin, parent_bend, parent_origin) : undefined;
				if (bend && parent_bend) {
					// Both have to bend around the same axis
					origin[2] = parent_origin[2];
					part.position = roundAll(turn(sub(origin, parent_origin)));
				}
				this.exportChildren(node.children || [], part, model, origin, bend);

			} else if (node instanceof Cube || is_mesh) {
				if (!this.isExported(node)) continue;
				let part = parent_part;
				if (!part) {
					// Shapes need a part to live in
					if (!loose_part) {
						loose_part = this.makePart(this.name, [0, 0, 0]);
						model.parts.push(loose_part);
					}
					part = loose_part;
				}
				part.shapes = part.shapes || [];
				let ctx = {
					part,
					name: node.name,
					position: turn(sub(node.origin, parent_part ? parent_origin : (Format.centered_grid ? [0, 0, 0] : [8, 0, 8]))),
					rotation: turnedRotation(node),
					bend: parent_bend
				};
				if (is_mesh) this.exportMesh(node, ctx);
				else this.exportCube(node, ctx, nodes);

			} else if (node.type != 'armature_bone') {
				this.skipped[node.type || 'element'] = (this.skipped[node.type || 'element'] || 0) + 1;
			}
		}
	}
	faceTexture(face, color) {
		let tex = face.getTexture();
		if (tex === null) return null;
		if (!(tex instanceof Texture) || tex.error) {
			this.missing_textures++;
			return this.textures.get(null, color || 0);
		}
		return this.textures.get(tex);
	}
	addShape(ctx, shape, entry) {
		ctx.part.shapes.push(shape);
		this.shapes.push({shape, entry});
	}

	// ---- Bends
	// Mine-imator bends a shape around its own position, and reads the height of a point from the local Y axis of the shape.
	// Pick a position on the bend axis for which both are correct. Returns that position and the local offset of the center.
	place(ctx, matrix, center, half_size) {
		if (!ctx.bend) return {position: center, offset: [0, 0, 0]};
		let e = matrix.elements;
		let axes = [[e[0], e[1], e[2]], [e[4], e[5], e[6]], [e[8], e[9], e[10]]];
		let Y = axes[1], elbow = ctx.bend.offset;
		let y = center[1];
		if (Y[1] < 0.9999) {
			let extent = axes.reduce((sum, axis, i) => sum + Math.abs(axis[1]) * half_size[i], 0);
			let crosses = center[1] - extent < elbow - 0.01 && center[1] + extent > elbow + 0.01;
			let height = center[1];
			if (Y[1] < 0.5 || (Y[1] < 0.9 && !crosses)) {
				// Shapes that are not upright stay in one piece and follow one half of the limb
				height = elbow + (center[1] > elbow ? 1 : -1) * (half_size[1] + 5);
			}
			y = (height - Y[0]*center[0] - Y[2]*center[2] - Y[1]*center[1]) / (1 - Y[1]);
		}
		let position = [0, y, 0];
		let delta = sub(center, position);
		return {position, offset: axes.map(axis => dot(axis, delta))};
	}
	// Faces that cross the elbow with a sideways or upside down texture cannot bend natively
	needsUpright(ctx, {A, B, C}, [u0, v0, u1, v1]) {
		if (!ctx.bend) return false;
		let up = this.localUp(ctx), Y = norm(mul(B, -1));
		if (dot(up, Y) > 0.9 || Math.abs(dot(up, norm(cross(A, B)))) >= 0.8) return false;
		let heights = [[u0, v0], [u1, v0], [u0, v1], [u1, v1]].map(([u, v]) =>
			add(ctx.position, applyMatrix(ctx.rotation, add(add(mul(A, u), mul(B, v)), C)))[1]);
		return Math.min(...heights) < ctx.bend.offset - 0.01 && Math.max(...heights) > ctx.bend.offset + 0.01;
	}
	localUp(ctx) {
		let e = ctx.rotation.elements;
		return [e[1], e[5], e[9]];
	}

	// ---- Planes
	// Fills in a plane shape that shows the given UV rectangle where P = A*u + B*v + C (in element space)
	placePlane(ctx, shape, {A, B, C, normal, rect}, {thickness = 0, center = false, inset = 0, hide_back = false, joint = false} = {}) {
		let [u0, v0, u1, v1] = rect;
		let w = u1 - u0, h = v1 - v0;
		let X = norm(A), Y = norm(mul(B, -1)), N = cross(X, Y);
		let mirror = dot(N, normal) < 0;
		if (mirror) {
			X = mul(X, -1);
			N = mul(N, -1);
		}
		let middle = add(add(mul(A, (u0+u1)/2), mul(B, (v0+v1)/2)), C);
		let basis = new THREE.Matrix4().makeBasis(new THREE.Vector3(...X), new THREE.Vector3(...Y), new THREE.Vector3(...N));
		let angles = toAngles(basis.premultiply(ctx.rotation));
		let center_point = add(ctx.position, applyMatrix(ctx.rotation, middle));
		let {position, offset} = this.place(ctx, basis, center_point, [len(A)*w/2, len(B)*h/2, thickness]);
		if (joint && basis.elements[5] > 0.9999) {
			// Mine-imator only cuts shapes correctly that start next to the bend if they start at their own position
			position[1] -= len(B)*h/2;
			offset[1] += len(B)*h/2;
		}
		let scale = [
			(len(A)*w - inset*2) / w,
			(len(B)*h - inset*2) / h,
			thickness || 1
		];
		// Mine-imator extrudes 3D planes by one unit towards the front
		let z = thickness ? (center ? -0.5 : -1) : 0;
		// Binary fractions keep the size exact, otherwise Mine-imator could count an extra pixel
		let base = offset.map((n, i) => Math.round(n / scale[i] * 1024) / 1024);
		shape.from = add([round(-w/2), round(-h/2), z], base);
		shape.to = add([round(-w/2 + round(w)), round(-h/2 + round(h)), z], base);
		shape.uv = roundAll([u0, v0]);
		shape.position = roundAll(position);
		if (hasRotation(angles)) shape.rotation = angles;
		if (scale.some(s => !near(s, 1, 1e-6))) shape.scale = roundAll(scale, 6);
		if (joint) {
			// A block without depth
			shape.type = 'block';
			if (basis.elements[5] > 0.9999) {
				shape.from[1] = 0;
				shape.to[1] = round(h);
			}
			shape.to[2] = shape.from[2];
		}
		if (mirror) shape.texture_mirror = true;
		if (thickness) shape['3d'] = true;
		if (hide_back) shape.hide_back = true;
	}
	// Mine-imator only gives blocks a proper corner at the bend, planes get pinched there. So the faces around a limb become
	// blocks without depth where they cross the bend. The back of such a block shows the wrong part of the texture,
	// so keep it as small as possible if the inside of the limb can be seen.
	splitAtBend(ctx, {A, B, C, rect}, options) {
		let whole = [{rect, options}];
		if (!ctx.bend || !ctx.limb || options.thickness) return whole;
		let [u0, v0, u1, v1] = rect;
		let up = applyMatrix(ctx.rotation, norm(mul(B, -1)))[1];
		if (up < 0.5) return whole;
		let middle = add(add(mul(A, (u0+u1)/2), mul(B, (v0+v1)/2)), C);
		let half = len(B) * (v1 - v0) / 2;
		// Heights relative to the middle of the face
		let elbow = ctx.bend.offset - add(ctx.position, applyMatrix(ctx.rotation, middle))[1];
		let low = elbow - 0.5, high = elbow + 0.5;
		if (low > half - 1e-3 || high < 1e-3 - half) return whole;
		let joint = Object.assign({}, options, {joint: true});
		if (!ctx.limb.see_inside) return [{rect, options: joint}];
		let v = height => (v0+v1)/2 - height / len(B);
		let pieces = [];
		let top = v0, bottom = v1;
		if (high < half - 0.01) {
			top = v(high);
			pieces.push({rect: [u0, v0, u1, top], options});
		}
		if (low > 0.01 - half) {
			bottom = v(low);
			pieces.push({rect: [u0, bottom, u1, v1], options});
		}
		pieces.push({rect: [u0, top, u1, bottom], options: joint});
		return pieces;
	}
	// Faces that go around a limb. Single sheets are not, because both of their sides can be seen.
	limbInfo(faces, closed) {
		let sides = [];
		for (let {normal} of faces) {
			if (!sides.some(n => dot(n, normal) > 0.9)) sides.push(normal);
		}
		if (sides.length < 3) return null;
		return {see_inside: !closed || faces.some(({entry, uvs}) => !this.textures.isOpaque(entry, uvs))};
	}
	addPlane(ctx, surface, entry, options = {}) {
		let pieces = this.splitAtBend(ctx, surface, options);
		if (pieces.length > 1 || pieces[0].options.joint) {
			for (let piece of pieces) {
				let shape = {type: 'plane', description: ctx.name};
				this.placePlane(ctx, shape, {...surface, rect: piece.rect}, piece.options);
				this.addShape(ctx, shape, entry);
				this.stats.planes++;
			}
			return;
		}
		let shape = {type: 'plane', description: ctx.name};
		this.placePlane(ctx, shape, surface, options);
		this.addShape(ctx, shape, entry);
		this.stats[options.thickness ? 'planes_3d' : 'planes']++;
		return shape;
	}
	bake(ctx, tris, normal, options = {}) {
		let shape = {type: 'plane', description: ctx.name};
		let record = {shape, entry: null};
		ctx.part.shapes.push(shape);
		this.shapes.push(record);
		this.stats.planes++;
		this.stats.baked++;
		this.baker.add(tris, normal, shape, (shape, surface) => {
			record.entry = surface.entry;
			// The texture of the back is right, so these never have to be split
			let {joint} = this.splitAtBend(ctx, surface, options).pop().options;
			this.placePlane(ctx, shape, surface, joint ? {...options, joint} : options);
		}, ctx.bend && this.localUp(ctx), ctx.bend && ctx.limb);
	}

	// ---- Cubes
	cubeBox(cube) {
		let from = [], to = [];
		for (let i = 0; i < 3; i++) {
			let half = (cube.to[i] - cube.from[i]) / 2;
			let center = cube.from[i] + half;
			let stretch = cube.stretch ? cube.stretch[i] : 1;
			from[i] = center - (half + cube.inflate) * stretch - cube.origin[i];
			to[i] = center + (half + cube.inflate) * stretch - cube.origin[i];
		}
		if (cube.rescale === true && Format.rotate_cubes) {
			let factor = (cube.rotation || [0, 0, 0]).map(angle => {
				angle = Math.abs(angle);
				if (angle > 45) angle = 90 - angle;
				return 1 / Math.cos(THREE.MathUtils.degToRad(angle));
			});
			let scale = [factor[1]*factor[2], factor[0]*factor[2], factor[0]*factor[1]];
			for (let i = 0; i < 3; i++) {
				from[i] *= scale[i];
				to[i] *= scale[i];
			}
		}
		return {from, to};
	}
	is3DLayer(cube, siblings, flat) {
		let setting = cube.mineimator_3d || 'auto';
		if (setting != 'auto') return setting == 'on';
		if (this.options.layers == 'none') return false;
		if (flat) return this.options.layers == 'flat';
		if (!(cube.inflate > 0)) return false;
		if (/layer|hat|overlay|jacket|sleeve|pants|outer|second/i.test(cube.name)) return true;
		return siblings.some(other => other instanceof Cube && other !== cube && other.inflate < cube.inflate
			&& [0, 1, 2].every(i => near(other.from[i], cube.from[i]) && near(other.to[i], cube.to[i])));
	}
	exportCube(cube, ctx, siblings) {
		let {from, to} = this.cubeBox(cube);
		let size = sub(to, from);
		let flat = size.some(s => Math.abs(s) < 1e-3);
		let layer = this.is3DLayer(cube, siblings, flat);
		let faces = {};
		for (let key of FACES) {
			let face = cube.faces[key];
			if (!face || face.texture === null) continue;
			let entry = this.faceTexture(face, cube.color);
			if (entry) faces[key] = {face, entry};
		}
		let keys = Object.keys(faces);
		if (!keys.length) return;
		if (!layer && !flat && this.exportBlock(cube, ctx, from, to, faces)) return;

		let closed = keys.length == 6;
		let drawn_3d = 0, wanted_3d = 0;
		let visible = keys.filter(key => {
			let axis = {east: 0, west: 0, up: 1, down: 1, south: 2, north: 2}[key];
			return [0, 1, 2].every(i => i == axis || Math.abs(size[i]) >= 1e-3);
		});
		if (ctx.bend && !flat) {
			ctx.limb = this.limbInfo(visible.map(key => {
				let {points, uvs} = this.cubeFace(cube, key, faces[key].face, from, to);
				return {uvs, entry: faces[key].entry, normal: norm(cross(sub(points[1], points[0]), sub(points[2], points[0])))};
			}), closed);
		}
		for (let key of visible) {
			let {face, entry} = faces[key];
			let {points, uvs} = this.cubeFace(cube, key, face, from, to);
			points = points.map(turn);
			// TL, TR, BL, BR
			let normal = norm(cross(sub(points[2], points[0]), sub(points[1], points[0])));
			let us = uvs.map(uv => uv[0]), vs = uvs.map(uv => uv[1]);
			let rect = [Math.min(...us), Math.min(...vs), Math.max(...us), Math.max(...vs)];
			let hide_back = flat ? visible.length > 1 : closed;
			let affine = solveAffine(points, uvs);

			if (layer) {
				wanted_3d++;
				let whole = rect.every(n => near(n * entry.density[0], Math.round(n * entry.density[0])))
					&& rect.every(n => near(n, Math.round(n)));
				if (affine && whole && this.textures.contains(entry, ...rect)) {
					rect = this.safe3DRect(rect.map(Math.round), entry);
					let custom = Number(this.options.thickness) || 0;
					let thickness = custom > 0 ? custom : (!flat && cube.inflate > 0 ? cube.inflate : 1);
					this.addPlane(ctx, {...affine, normal, rect}, entry, {
						thickness, center: flat,
						// Keeps the sides of the pixels from flickering against the neighboring face
						inset: flat ? 0 : 0.01
					});
					drawn_3d++;
					// An extruded plane already has both sides
					if (flat) return;
					continue;
				}
			}
			if (affine && this.textures.contains(entry, ...rect) && !this.needsUpright(ctx, affine, rect)) {
				this.addPlane(ctx, {...affine, normal, rect}, entry, {hide_back});
			} else {
				let make = ids => {
					let p = ids.map(i => points[i]), uv = ids.map(i => uvs[i]);
					return {p, uv, entry, affine: solveAffine(p, uv)};
				};
				this.bake(ctx, [make([0, 2, 1]), make([2, 3, 1])], normal, {hide_back});
			}
		}
		if (wanted_3d > drawn_3d) this.flat_layers.push(cube.name);
	}
	// Mine-imator rounds the UV rectangle of 3D planes up to whole pixels. Compensate where division errors would add a pixel
	safe3DRect(rect, entry) {
		let side = Math.max(...entry.uv_size);
		let pixels = Math.max(entry.canvas.width, entry.canvas.height);
		let exceeds = n => Math.ceil(n / side * pixels) > Math.round(n * pixels / side);
		let [u0, v0, u1, v1] = rect;
		let w = u1 - u0, h = v1 - v0;
		const nudge = 2e-5;
		if (exceeds(u0)) u0 -= nudge;
		if (exceeds(v0)) v0 -= nudge;
		return [u0, v0, u0 + (exceeds(w) ? w - nudge : w), v0 + (exceeds(h) ? h - nudge : h)];
	}
	// Box UV cubes with six textured faces are native blocks
	exportBlock(cube, ctx, from, to, faces) {
		if (!cube.box_uv || Object.keys(faces).length != 6) return false;
		let entry = faces.north.entry;
		if (FACES.some(key => faces[key].entry !== entry || faces[key].face.rotation)) return false;
		let uv_size = cube.size(undefined, Format.box_uv_float_size != true);
		if (uv_size.some(s => s < 1e-3) || sub(to, from).some(s => s <= 0)) return false;
		let [w, h, d] = uv_size;
		let [u, v] = cube.uv_offset;
		if (!this.textures.contains(entry, u, v, u + 2*(w + d), v + h + d)) return false;

		let shape = {type: 'block', description: cube.name};
		let box_from = [-to[0], from[1], -to[2]], box_to = [-from[0], to[1], -from[2]];
		// Mine-imator bends around the position of the shape, see place()
		let half = mul(sub(box_to, box_from), 0.5);
		let middle = add(box_from, half);
		let {position, offset} = this.place(ctx, ctx.rotation, add(ctx.position, applyMatrix(ctx.rotation, middle)), half);
		if (ctx.bend) {
			box_from = sub(offset, half);
			box_to = add(offset, half);
		} else {
			position = ctx.position;
		}
		let real = [0, 1, 2].map(i => cube.to[i] - cube.from[i]);
		let simple = !(cube.stretch && cube.stretch.some(s => s != 1)) && cube.rescale !== true
			&& uv_size.every((s, i) => near(s, real[i], 1e-6));
		if (simple) {
			let inflate = cube.inflate || 0;
			shape.from = roundAll(box_from.map(n => n + inflate));
			shape.to = roundAll(box_to.map(n => n - inflate));
			if (inflate) shape.inflate = round(inflate);
		} else {
			// Mine-imator derives the UV size from the box size, so write the UV size and scale it to the real size
			let scale = uv_size.map((s, i) => (box_to[i] - box_from[i]) / s);
			shape.from = roundAll(box_from.map((n, i) => n / scale[i]));
			shape.to = roundAll(shape.from.map((n, i) => n + uv_size[i]));
			shape.scale = roundAll(scale, 6);
		}
		shape.uv = roundAll([u + d, v + d]);
		shape.position = roundAll(position);
		let angles = toAngles(ctx.rotation);
		if (hasRotation(angles)) shape.rotation = angles;
		if (cube.mirror_uv) shape.texture_mirror = true;
		this.addShape(ctx, shape, entry);
		this.stats.blocks++;
		return true;
	}
	cubeFace(cube, key, face, f, t) {
		let points = {
			east:  [[t[0],t[1],t[2]], [t[0],t[1],f[2]], [t[0],f[1],t[2]], [t[0],f[1],f[2]]],
			west:  [[f[0],t[1],f[2]], [f[0],t[1],t[2]], [f[0],f[1],f[2]], [f[0],f[1],t[2]]],
			up:    [[f[0],t[1],f[2]], [t[0],t[1],f[2]], [f[0],t[1],t[2]], [t[0],t[1],t[2]]],
			down:  [[f[0],f[1],t[2]], [t[0],f[1],t[2]], [f[0],f[1],f[2]], [t[0],f[1],f[2]]],
			south: [[f[0],t[1],t[2]], [t[0],t[1],t[2]], [f[0],f[1],t[2]], [t[0],f[1],t[2]]],
			north: [[t[0],t[1],f[2]], [f[0],t[1],f[2]], [t[0],f[1],f[2]], [f[0],f[1],f[2]]]
		}[key];
		let uv = face.uv.slice();
		if (cube.box_uv) {
			let [w, h, d] = cube.size(undefined, Format.box_uv_float_size != true);
			let layout = {
				east:  [0, d, d, h],
				west:  [d+w, d, d, h],
				up:    [d+w, d, -w, -d],
				down:  [d+w*2, 0, -w, d],
				south: [d*2+w, d, w, h],
				north: [d, d, w, h]
			};
			let source = key;
			if (cube.mirror_uv) source = {east: 'west', west: 'east'}[key] || key;
			let [x, y, sx, sy] = layout[source];
			if (cube.mirror_uv) {
				x += sx;
				sx = -sx;
			}
			uv = [x, y, x + sx, y + sy].map((n, i) => n + cube.uv_offset[i % 2]);
		}
		// Faces without UV area show a single line of pixels
		for (let i = 0; i < 2; i++) {
			if (Math.abs(uv[i] - uv[i+2]) < 1e-3) uv[i+2] = uv[i] + (uv[i] >= 0.01 ? -0.01 : 0.01);
		}
		let uvs = [[uv[0],uv[1]], [uv[2],uv[1]], [uv[0],uv[3]], [uv[2],uv[3]]];
		for (let rotation = face.rotation || 0; rotation > 0; rotation -= 90) {
			uvs = [uvs[2], uvs[0], uvs[3], uvs[1]];
		}
		return {points, uvs};
	}

	// ---- Meshes
	exportMesh(mesh, ctx) {
		let options = {hide_back: false};
		if (mesh.shading == 'smooth') this.smooth_meshes++;
		let rects = [], loose = [], outline = [];
		for (let fkey in mesh.faces) {
			let face = mesh.faces[fkey];
			if (face.vertices.length < 3) continue;
			if (face.texture === null) {
				this.transparent_faces++;
				continue;
			}
			let entry = this.faceTexture(face, mesh.color);
			if (!entry) continue;
			// Blockbench only sorts the corners of quads
			let vkeys = (face.vertices.length == 4 ? face.getSortedVertices() : face.vertices).filter(key => mesh.vertices[key]);
			if (vkeys.length < 3) continue;
			let points = vkeys.map(key => turn(mesh.vertices[key]));
			let uvs = entry.blank
				? this.blankUVs(points, entry)
				: vkeys.map(key => (face.uv[key] || [0, 0]).slice());
			let make = ids => {
				let p = ids.map(i => points[i]), uv = ids.map(i => uvs[i]);
				let normal = cross(sub(p[1], p[0]), sub(p[2], p[0]));
				if (len(normal) < 1e-7) return;
				return {p, uv, entry, normal: norm(normal), vkeys: ids.map(i => vkeys[i]), affine: solveAffine(p, uv)};
			};
			let tris = [];
			for (let i = 2; i < vkeys.length; i++) tris.push(make([0, i-1, i]));
			tris = tris.filter(Boolean);
			if (!tris.length) continue;
			outline.push({vkeys, uvs, entry, normal: tris[0].normal});
			let rect = vkeys.length == 4 && tris.length == 2 && this.rectOf(points, uvs, tris[0]);
			if (rect && this.textures.contains(entry, ...rect) && !this.needsUpright(ctx, tris[0].affine, rect)) {
				rects.push({rect, entry, normal: tris[0].normal, affine: tris[0].affine});
			} else {
				loose.push(...tris);
			}
		}
		if (ctx.bend) {
			let edges = new Map();
			for (let {vkeys} of outline) vkeys.forEach((key, i) => {
				let edge = [key, vkeys[(i+1) % vkeys.length]].sort().join();
				edges.set(edge, (edges.get(edge) || 0) + 1);
			});
			ctx.limb = this.limbInfo(outline, [...edges.values()].every(n => n > 1));
		}
		loose = this.pairTriangles(loose, rects, ctx);
		for (let {rect, entry, normal, affine} of this.mergeRects(rects)) {
			this.addPlane(ctx, {...affine, normal, rect}, entry, options);
		}
		for (let group of this.groupCoplanar(loose)) {
			this.bake(ctx, group, group[0].normal, options);
		}
	}
	// The UVs of untextured faces do not matter, so use some that keep rectangles rectangular
	blankUVs(points, entry) {
		let X = norm(sub(points[1], points[0]));
		let N = cross(X, sub(points[2], points[0]));
		let Y = norm(cross(N, X));
		let flat = points.map(p => [dot(sub(p, points[0]), X), dot(sub(p, points[0]), Y)]);
		let min = [0, 1].map(i => Math.min(...flat.map(p => p[i])));
		let size = Math.max(...flat.flatMap(p => [p[0] - min[0], p[1] - min[1]]), 1e-3);
		let scale = (entry.uv_size[0] - 2) / size;
		return flat.map(p => [1 + (p[0] - min[0]) * scale, 1 + (p[1] - min[1]) * scale]);
	}
	// UV rectangle of a quad, if it is a rectangle in space as well as on the texture
	rectOf(points, uvs, {affine}) {
		if (!affine || !isOrthogonal(affine)) return;
		let {A, B, C} = affine;
		let expected = add(add(mul(A, uvs[3][0]), mul(B, uvs[3][1])), C);
		let size = Math.max(len(sub(points[2], points[0])), 1e-3);
		if (len(sub(expected, points[3])) > size * 1e-3) return;
		let us = uvs.map(uv => uv[0]), vs = uvs.map(uv => uv[1]);
		let rect = [Math.min(...us), Math.min(...vs), Math.max(...us), Math.max(...vs)];
		let corners = new Set();
		for (let [u, v] of uvs) {
			let left = near(u, rect[0]), top = near(v, rect[1]);
			if (!left && !near(u, rect[2]) || !top && !near(v, rect[3])) return;
			corners.add((left ? 1 : 0) + (top ? 2 : 0));
		}
		return corners.size == 4 ? rect : undefined;
	}
	surfaceKey({entry, affine, normal}) {
		return [entry.key, ...[affine.A, affine.B, affine.C, normal].flatMap(v => v.map(n => Math.round(n * 500) || 0))].join();
	}
	// Triangulated models: join two triangles that make up a rectangle
	pairTriangles(tris, rects, ctx) {
		let open = new Map(), rest = new Set(tris);
		for (let tri of tris) {
			if (!tri.affine || !isOrthogonal(tri.affine)) continue;
			let us = tri.uv.map(uv => uv[0]), vs = tri.uv.map(uv => uv[1]);
			let rect = [Math.min(...us), Math.min(...vs), Math.max(...us), Math.max(...vs)];
			if (!this.textures.contains(tri.entry, ...rect) || this.needsUpright(ctx, tri.affine, rect)) continue;
			let corners = tri.uv.map(([u, v]) => {
				let left = near(u, rect[0]), top = near(v, rect[1]);
				if (!left && !near(u, rect[2]) || !top && !near(v, rect[3])) return -1;
				return (left ? 1 : 0) + (top ? 2 : 0);
			});
			if (corners.includes(-1) || new Set(corners).size < 3) continue;
			let missing = [0, 1, 2, 3].find(c => !corners.includes(c));
			let base = this.surfaceKey(tri) + '|' + rect.map(n => Math.round(n * 1000)).join();
			let partner = open.get(base + '|' + (3 - missing));
			if (partner) {
				open.delete(base + '|' + (3 - missing));
				rest.delete(tri);
				rest.delete(partner);
				rects.push({rect, entry: tri.entry, normal: tri.normal, affine: tri.affine});
			} else {
				open.set(base + '|' + missing, tri);
			}
		}
		return [...rest];
	}
	// Join neighboring rectangles with continuous UVs to keep the shape count low
	mergeRects(rects) {
		let groups = new Map();
		for (let item of rects) {
			let key = this.surfaceKey(item);
			if (!groups.has(key)) groups.set(key, []);
			groups.get(key).push(item);
		}
		let result = [];
		for (let items of groups.values()) {
			for (let changed = items.length > 1; changed;) {
				changed = false;
				for (let axis of [0, 1]) {
					let other = 1 - axis;
					items.sort((a, b) => a.rect[other] - b.rect[other] || a.rect[other+2] - b.rect[other+2] || a.rect[axis] - b.rect[axis]);
					let merged = [];
					for (let item of items) {
						let last = merged[merged.length - 1];
						if (last && near(last.rect[other], item.rect[other]) && near(last.rect[other+2], item.rect[other+2])
							&& near(last.rect[axis+2], item.rect[axis])) {
							last.rect[axis+2] = item.rect[axis+2];
							changed = true;
						} else {
							merged.push({...item, rect: item.rect.slice()});
						}
					}
					items = merged;
				}
			}
			result.push(...items);
		}
		return result;
	}
	// Connected triangles on the same plane share one baked plane
	groupCoplanar(tris) {
		let by_vertex = new Map();
		tris.forEach(tri => tri.vkeys.forEach(key => {
			if (!by_vertex.has(key)) by_vertex.set(key, []);
			by_vertex.get(key).push(tri);
		}));
		let done = new Set(), groups = [];
		for (let tri of tris) {
			if (done.has(tri)) continue;
			done.add(tri);
			let group = [tri], depth = dot(tri.p[0], tri.normal);
			for (let i = 0; i < group.length; i++) {
				for (let key of group[i].vkeys) for (let other of by_vertex.get(key)) {
					if (done.has(other) || dot(other.normal, tri.normal) < 0.999999) continue;
					if (other.p.some(p => !near(dot(p, tri.normal), depth, 1e-3))) continue;
					done.add(other);
					group.push(other);
				}
			}
			groups.push(group);
		}
		return groups;
	}
}

// ---------------------------------------------------------------- Export

function buildModel(name, options, taken_names) {
	return new Builder(name, options, taken_names).build();
}
function toJSON(model) {
	// Short number lists stay on one line, like in the files that come with Mine-imator
	return JSON.stringify(model, null, '\t').replace(/\[\s+(-?[\d.e-]+(?:,\s+-?[\d.e-]+)*)\s+\]/g, (all, list) => `[ ${list.replace(/\s+/g, ' ')} ]`);
}
function report(result, saved_as) {
	let {stats, warnings} = result;
	let summary = `${stats.parts} parts, ${stats.blocks} blocks, ${stats.planes} planes, ${stats.planes_3d} 3D planes, ${stats.bends} bends`;
	// Mine-imator does not look for .mimodel files inside of archives
	if (/\.zip$/.test(saved_as)) warnings = ['Extract the .zip before opening the .mimodel in Mine-imator, and keep the texture files next to it.', ...warnings];
	if (warnings.length) {
		Blockbench.showMessageBox({
			title: 'Mine-imator export finished',
			icon: 'info',
			message: `Saved **${saved_as}** (${summary}).\n\n` + warnings.map(w => `* ${w}`).join('\n')
		});
	} else {
		Blockbench.showQuickMessage(`Exported ${saved_as}: ${summary}`, 2500);
	}
}
function defaultName() {
	return safeName((Project.name || Project.geometry_name || 'model').replace(/\.(bbmodel|geo|json|mimodel)$/i, '').replace(/^geometry\./, '')) || 'model';
}
async function runExport(options) {
	let name = defaultName();
	if (typeof isApp != 'undefined' && isApp) {
		Blockbench.export({
			resource_id: 'mimodel',
			type: 'Mine-imator Model',
			extensions: ['mimodel'],
			name,
			content: '',
			custom_writer(content, path) {
				let match = path.match(/^(.*[\\/])([^\\/]*)$/);
				let folder = match[1];
				let file_name = match[2].replace(/\.mimodel$/i, '');
				// Never write over the texture files that this project was made with
				let normalize = p => p.replace(/\\/g, '/').toLowerCase();
				let taken = Texture.all.filter(t => t.path && normalize(t.path).startsWith(normalize(folder)))
					.map(t => t.path.slice(folder.length));
				let result = buildModel(file_name, options, taken);
				for (let {name, canvas} of result.textures) {
					Blockbench.writeFile(folder + name, {savetype: 'image', content: canvas.toDataURL('image/png')});
				}
				Blockbench.writeFile(path, {content: toJSON(result.model)});
				report(result, file_name + '.mimodel');
			}
		});
	} else {
		let result = buildModel(name, options);
		let zip = new JSZip();
		zip.file(result.model.name + '.mimodel', toJSON(result.model));
		for (let {name, canvas} of result.textures) {
			zip.file(name, canvas.toDataURL('image/png').split(',')[1], {base64: true});
		}
		let content = await zip.generateAsync({type: 'blob'});
		Blockbench.export({
			type: 'Zip Archive',
			extensions: ['zip'],
			name: result.model.name,
			content,
			savetype: 'zip'
		}, () => report(result, result.model.name + '.zip'));
	}
}
function showDialog() {
	new Dialog({
		id: 'mineimator_export',
		title: 'Export Mine-imator Model',
		width: 540,
		form: {
			layers: {
				label: '3D pixels', type: 'select', value: last_options.layers,
				description: 'Turns the pixels of a cube into real 3D pixels. You can override this for each cube in the Element panel.',
				options: {
					auto: 'Skin layers (hat, jacket, sleeves...)',
					flat: 'Skin layers and flat cubes',
					none: 'Off'
				}
			},
			thickness: {
				label: '3D pixel depth', type: 'number', value: last_options.thickness, min: 0, max: 16, step: 0.25,
				description: '0 fills the gap between the layer and the body'
			},
			bends: {
				label: 'Bendable arms and legs', type: 'checkbox', value: last_options.bends,
				description: 'Adds elbows and knees to groups named like an arm or leg. You can override this for each group in the Element panel.'
			},
			detail: {
				label: 'Mesh detail', type: 'number', value: last_options.detail, min: 1, max: 64, step: 1,
				description: 'Pixels per unit for triangles and other mesh faces that are not rectangles. Higher values give smoother edges and a larger texture.'
			},
			hidden: {
				label: 'Include hidden elements', type: 'checkbox', value: last_options.hidden,
				description: 'Skin layers are hidden by default in Blockbench'
			}
		},
		onConfirm(form) {
			Object.assign(last_options, form);
			this.hide();
			runExport(form).catch(error => {
				console.error(error);
				Blockbench.showMessageBox({title: 'Mine-imator export failed', icon: 'error', message: String(error?.message || error)});
			});
		}
	}).show();
}

BBPlugin.register(PLUGIN_ID, {
	title: 'Mine-imator Exporter',
	author: 'KaiKozue',
	icon: 'movie',
	description: 'Export .mimodel files for Mine-imator with 3D skin layers and meshes',
	about: 'Use **File > Export > Export Mine-imator Model**. On desktop, the model is saved with its textures next to it. In the web app you get a .zip: extract it first, then open the .mimodel in Mine-imator. Keep the texture files next to it.\n\nCubes named like a skin layer, or inflated around another cube, become real 3D pixels that follow skin changes in Mine-imator. Groups named like an arm or a leg get an elbow or knee bend. Mesh faces that are not rectangles are drawn onto an extra texture.',
	tags: ['Exporter', 'Animation'],
	version: '1.2.2',
	min_version: '5.0.0',
	variant: 'both',
	onload() {
		properties.push(new Property(Group, 'enum', 'mineimator_bend', {
			default: 'auto',
			values: ['auto', 'elbow', 'knee', 'off'],
			inputs: {
				element_panel: {
					input: {
						label: 'Mine-imator bend', type: 'select',
						description: 'Lets this limb bend in Mine-imator. Automatic detects arms and legs by their name.',
						options: {auto: 'Automatic', elbow: 'Elbow', knee: 'Knee', off: 'Off'}
					}
				}
			}
		}));
		properties.push(new Property(Cube, 'enum', 'mineimator_3d', {
			default: 'auto',
			values: ['auto', 'on', 'off'],
			inputs: {
				element_panel: {
					input: {
						label: 'Mine-imator 3D pixels', type: 'select',
						description: 'Export this cube with real 3D pixels for Mine-imator',
						options: {auto: 'Automatic', on: 'On', off: 'Off'}
					}
				}
			}
		}));
		codec = new Codec('mineimator_mimodel', {
			name: 'Mine-imator Model',
			extension: 'mimodel',
			remember: false,
			compile(options = {}) {
				let result = buildModel(options.name || defaultName(), options);
				return options.raw ? result : toJSON(result.model);
			},
			export() {
				showDialog();
			}
		});
		action = new Action('export_mineimator_model', {
			name: 'Export Mine-imator Model',
			description: 'Export a .mimodel with 3D skin layers and meshes',
			icon: 'movie',
			category: 'file',
			condition: () => !!Project,
			click: showDialog
		});
		codec.export_action = action;
		MenuBar.addAction(action, 'file.export');
	},
	onunload() {
		action.delete();
		codec.delete();
		properties.forEach(property => property.delete());
		properties = [];
	}
});

})();
