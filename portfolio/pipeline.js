/* 3D view of the CDC pipeline: MySQL → Debezium → Redpanda → Elasticsearch + TimescaleDB.
   three.js is loaded only when the section nears the viewport. The legend buttons
   and detail text work without it, so a missing WebGL just hides the canvas. */

const THREE_URL = "https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.js";

const COLORS = {
  source: 0xa882ff,
  stream: 0x7c9cff,
  search: 0x7c9cff,
  analytics: 0x5ec98a,
};

const STAGES = [
  {
    id: "mysql",
    name: "MySQL",
    sub: "binlog",
    shape: "db",
    color: COLORS.source,
    title: "MySQL · the source of truth",
    detail:
      "Every insert and update to users, billing, and reports is written to the binlog. The pipeline reads from there, so the application code never changes.",
  },
  {
    id: "debezium",
    name: "Debezium",
    sub: "change capture",
    shape: "capture",
    color: COLORS.stream,
    title: "Debezium · change capture",
    detail:
      "Tails the binlog and turns each row change into an event — about 5K events a minute at peak.",
  },
  {
    id: "redpanda",
    name: "Redpanda",
    sub: "event log",
    shape: "log",
    color: COLORS.stream,
    title: "Redpanda · the event log",
    detail:
      "Kafka-compatible topics buffer the stream and fan it out, so search and analytics consume the same changes independently.",
  },
  {
    id: "elastic",
    name: "Elasticsearch",
    sub: "52M+ users",
    shape: "db",
    color: COLORS.search,
    title: "Elasticsearch · search and audit",
    detail:
      "User, billing, and report changes merge into one index for search across 52M+ users, plus a per-record audit history with diffs.",
  },
  {
    id: "timescale",
    name: "TimescaleDB",
    sub: "p95 ~60 ms",
    shape: "db",
    color: COLORS.analytics,
    title: "TimescaleDB · analytics",
    detail:
      "3 hypertables, 16 continuous aggregates, and 5 years of backfilled data. Dashboard API p95 dropped from ~300 ms to ~60 ms.",
  },
];

/* [x, y, z] per layout. Wide screens flow left → right, narrow ones top → bottom. */
const LAYOUTS = {
  wide: {
    mysql: [-3.5, 0, 0],
    debezium: [-1.3, 0, 0.3],
    redpanda: [0.9, 0, -0.2],
    elastic: [3.4, 1.05, 0],
    timescale: [3.4, -1.05, 0],
    bounds: { minX: -4.2, maxX: 4.2, minY: -2.0, maxY: 1.55 },
  },
  tall: {
    mysql: [0, 3.3, 0],
    debezium: [0, 1.55, 0.3],
    redpanda: [0, -0.2, -0.2],
    elastic: [-1.25, -2.1, 0],
    timescale: [1.25, -2.1, 0],
    bounds: { minX: -2.2, maxX: 2.2, minY: -3.1, maxY: 3.75 },
    // Labels under stacked nodes would sit on the pipe, so these go beside them.
    beside: ["mysql", "debezium", "redpanda"],
  },
};

const EDGES = [
  ["mysql", "debezium"],
  ["debezium", "redpanda"],
  ["redpanda", "elastic"],
  ["redpanda", "timescale"],
];

const PARTICLES = 90;
const SPEED = 1.5; // world units per second

const stage = document.querySelector("[data-pipeline]");
if (stage) setup(stage);

function setup(stage) {
  const detailEl = document.querySelector("[data-pipeline-detail]");
  const buttons = Array.from(document.querySelectorAll("[data-stage]"));
  const listeners = new Set();

  function select(id) {
    const s = STAGES.find((x) => x.id === id);
    if (!s) return;
    buttons.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.stage === id)));
    if (detailEl) {
      detailEl.textContent = "";
      const strong = document.createElement("strong");
      strong.textContent = s.title;
      detailEl.append(strong, document.createTextNode(" — " + s.detail));
    }
    listeners.forEach((fn) => fn(id));
  }

  buttons.forEach((b) => b.addEventListener("click", () => select(b.dataset.stage)));

  const api = { select, onSelect: (fn) => listeners.add(fn) };

  if (!("IntersectionObserver" in window)) {
    boot(stage, api);
    return;
  }
  const io = new IntersectionObserver(
    (entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        io.disconnect();
        boot(stage, api);
      }
    },
    { rootMargin: "300px 0px" }
  );
  io.observe(stage);
}

async function boot(stage, api) {
  let THREE;
  try {
    THREE = await import(THREE_URL);
  } catch {
    stage.classList.add("is-unavailable");
    return;
  }

  const canvas = stage.querySelector("canvas");
  const labelsEl = stage.querySelector(".pl-labels");
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  } catch {
    stage.classList.add("is-unavailable");
    return;
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setClearColor(0x000000, 0);

  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 100);
  const glowTex = makeGlowTexture(THREE);

  const labels = new Map();
  STAGES.forEach((s) => {
    const el = document.createElement("div");
    el.className = "pl-label";
    el.innerHTML = "<span></span><small></small>";
    el.firstChild.textContent = s.name;
    el.lastChild.textContent = s.sub;
    labelsEl.appendChild(el);
    labels.set(s.id, el);
  });

  let world = null; // rebuilt when the layout flips between wide and tall
  let layoutKey = "";
  let active = null;
  let hovered = null;
  let elapsed = 0;
  let last = 0;
  let raf = 0;
  let inView = true;
  const pointer = { x: 0, y: 0, tx: 0, ty: 0 };

  function build(key) {
    if (world) disposeWorld(world);
    layoutKey = key;
    const layout = LAYOUTS[key];
    const root = new THREE.Group();
    scene.add(root);

    const nodes = new Map();
    STAGES.forEach((s) => {
      const node = makeNode(THREE, s, glowTex);
      node.group.position.fromArray(layout[s.id]);
      root.add(node.group);
      nodes.set(s.id, node);
    });

    const curves = new Map();
    EDGES.forEach(([a, b], i) => {
      const pa = new THREE.Vector3().fromArray(layout[a]);
      const pb = new THREE.Vector3().fromArray(layout[b]);
      const mid = pa.clone().lerp(pb, 0.5);
      mid.z += i % 2 ? -0.35 : 0.35;
      const curve = new THREE.CatmullRomCurve3([pa, mid, pb]);
      const color = b === "timescale" ? COLORS.analytics : b === "elastic" ? COLORS.search : COLORS.stream;
      const tube = new THREE.Mesh(
        new THREE.TubeGeometry(curve, 48, 0.03, 8, false),
        new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.28, depthWrite: false })
      );
      root.add(tube);
      curves.set(a + ">" + b, { curve, length: curve.getLength(), from: a, to: b });
    });

    const trunk = [curves.get("mysql>debezium"), curves.get("debezium>redpanda")];
    const routes = [
      { segs: [...trunk, curves.get("redpanda>elastic")], color: new THREE.Color(COLORS.search) },
      { segs: [...trunk, curves.get("redpanda>timescale")], color: new THREE.Color(COLORS.analytics) },
    ];
    routes.forEach((r) => {
      r.total = r.segs.reduce((sum, s) => sum + s.length, 0);
    });

    const positions = new Float32Array(PARTICLES * 3);
    const colors = new Float32Array(PARTICLES * 3);
    const geom = new THREE.BufferGeometry();
    geom.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geom.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    const points = new THREE.Points(
      geom,
      new THREE.PointsMaterial({
        size: 0.22,
        map: glowTex,
        vertexColors: true,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      })
    );
    root.add(points);

    const source = new THREE.Color(COLORS.source);
    const particles = [];
    for (let i = 0; i < PARTICLES; i++) {
      const route = routes[i % 3 === 2 ? 1 : 0];
      particles.push({
        route,
        // Spread evenly so a still frame (reduced motion) already looks busy.
        u: (i / PARTICLES) * route.total,
        speed: SPEED * (0.8 + Math.random() * 0.4),
        seg: -1,
        jitter: new THREE.Vector3((Math.random() - 0.5) * 0.06, (Math.random() - 0.5) * 0.06, (Math.random() - 0.5) * 0.06),
      });
    }

    world = {
      root, nodes, routes, points, positions, colors, particles, source,
      bounds: layout.bounds,
      beside: new Set(layout.beside || []),
    };
    fitCamera();
  }

  function fitCamera() {
    const { width, height } = stage.getBoundingClientRect();
    if (!width || !height) return;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    const b = world.bounds;
    const w = b.maxX - b.minX;
    const h = b.maxY - b.minY;
    const halfFov = THREE.MathUtils.degToRad(camera.fov / 2);
    const halfH = Math.max(h / 2, w / 2 / camera.aspect) * 1.08;
    camera.position.set((b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2, halfH / Math.tan(halfFov));
    camera.lookAt((b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2, 0);
    camera.updateProjectionMatrix();
  }

  const tmp = new THREE.Vector3();

  function step(dt) {
    const { particles, positions, colors, nodes, source } = world;
    const c = new THREE.Color();
    particles.forEach((p, i) => {
      p.u += p.speed * dt;
      if (p.u >= p.route.total) {
        const end = p.route.segs[p.route.segs.length - 1].to;
        nodes.get(end).pulse = 1;
        p.u -= p.route.total;
        p.seg = -1;
      }
      let d = p.u;
      let k = 0;
      while (k < p.route.segs.length - 1 && d > p.route.segs[k].length) {
        d -= p.route.segs[k].length;
        k++;
      }
      if (k !== p.seg) {
        if (p.seg !== -1) nodes.get(p.route.segs[k].from).pulse = 1;
        p.seg = k;
      }
      const seg = p.route.segs[k];
      seg.curve.getPointAt(Math.min(d / seg.length, 1), tmp).add(p.jitter);
      positions.set([tmp.x, tmp.y, tmp.z], i * 3);
      // Events start violet at MySQL and take on their branch colour downstream.
      const mix = Math.min(p.u / (p.route.segs[0].length + p.route.segs[1].length), 1);
      c.copy(source).lerp(p.route.color, mix);
      colors.set([c.r, c.g, c.b], i * 3);
    });
    world.points.geometry.attributes.position.needsUpdate = true;
    world.points.geometry.attributes.color.needsUpdate = true;

    nodes.forEach((node, id) => {
      node.pulse = Math.max(0, node.pulse - dt * 2.2);
      const focus = id === active || id === hovered;
      const dim = active && !focus;
      node.glow.material.opacity = (dim ? 0.18 : 0.32) + node.pulse * 0.25 + (focus ? 0.25 : 0);
      const s = 1.9 + node.pulse * 0.35 + (focus ? 0.4 : 0);
      node.glow.scale.set(s, s, 1);
      node.edges.material.opacity = dim ? 0.45 : 0.95;
      if (node.spin) node.spin.rotation.y += dt * 0.6;
    });

    pointer.x += (pointer.tx - pointer.x) * Math.min(dt * 4, 1);
    pointer.y += (pointer.ty - pointer.y) * Math.min(dt * 4, 1);
    world.root.rotation.y = Math.sin(elapsed * 0.25) * 0.08 + pointer.x * 0.18;
    world.root.rotation.x = pointer.y * 0.1;
  }

  function placeLabels() {
    const { width, height } = stage.getBoundingClientRect();
    world.nodes.forEach((node, id) => {
      const beside = world.beside.has(id);
      node.group.getWorldPosition(tmp);
      if (beside) tmp.x += 0.62;
      else tmp.y -= 0.62;
      tmp.project(camera);
      const x = (tmp.x * 0.5 + 0.5) * width;
      const y = (-tmp.y * 0.5 + 0.5) * height;
      const el = labels.get(id);
      el.style.textAlign = beside ? "left" : "center";
      el.style.transform = beside
        ? `translate(${x}px, ${y}px) translate(0, -50%)`
        : `translate(${x}px, ${y}px) translate(-50%, 0)`;
      el.classList.toggle("is-active", id === active || id === hovered);
      el.classList.toggle("is-dim", Boolean(active) && id !== active && id !== hovered);
    });
  }

  function render() {
    renderer.render(scene, camera);
    placeLabels();
  }

  function frame(now) {
    raf = 0;
    const dt = last ? Math.min((now - last) / 1000, 0.05) : 0;
    last = now;
    elapsed += dt;
    step(dt);
    render();
    schedule();
  }

  function schedule() {
    if (raf || reduceMotion.matches || !inView || document.hidden) {
      if (!raf) last = 0;
      return;
    }
    raf = requestAnimationFrame(frame);
  }

  function still() {
    // One frame without motion: used for reduced motion and after resizes/selection.
    step(0);
    render();
  }

  function chooseLayout() {
    const { width, height } = stage.getBoundingClientRect();
    return width / Math.max(height, 1) < 1.1 ? "tall" : "wide";
  }

  /* Picking nodes with the pointer. */
  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  function pick(evt) {
    const rect = canvas.getBoundingClientRect();
    ndc.set(((evt.clientX - rect.left) / rect.width) * 2 - 1, -((evt.clientY - rect.top) / rect.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    const hits = raycaster.intersectObjects(
      Array.from(world.nodes.values(), (n) => n.hit),
      false
    );
    return hits.length ? hits[0].object.userData.id : null;
  }

  canvas.addEventListener("pointermove", (evt) => {
    const rect = canvas.getBoundingClientRect();
    pointer.tx = ((evt.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.ty = ((evt.clientY - rect.top) / rect.height) * 2 - 1;
    const id = evt.pointerType === "mouse" ? pick(evt) : null;
    if (id !== hovered) {
      hovered = id;
      stage.classList.toggle("is-hover", Boolean(id));
      if (reduceMotion.matches) still();
    }
  });
  canvas.addEventListener("pointerleave", () => {
    pointer.tx = pointer.ty = 0;
    hovered = null;
    stage.classList.remove("is-hover");
    if (reduceMotion.matches) still();
  });
  canvas.addEventListener("click", (evt) => {
    const id = pick(evt);
    if (id) api.select(id);
  });

  api.onSelect((id) => {
    active = id;
    if (reduceMotion.matches || !inView) still();
  });

  /* Lifecycle: pause offscreen and in background tabs, rebuild on layout flips. */
  if ("IntersectionObserver" in window) {
    new IntersectionObserver((entries) => {
      inView = entries[0].isIntersecting;
      schedule();
    }).observe(stage);
  }
  document.addEventListener("visibilitychange", schedule);
  reduceMotion.addEventListener?.("change", () => {
    still();
    schedule();
  });

  let resizeQueued = false;
  new ResizeObserver(() => {
    if (resizeQueued) return;
    resizeQueued = true;
    requestAnimationFrame(() => {
      resizeQueued = false;
      const key = chooseLayout();
      if (key !== layoutKey) build(key);
      else fitCamera();
      still();
    });
  }).observe(stage);

  build(chooseLayout());
  still();
  schedule();
}

function makeNode(THREE, s, glowTex) {
  const group = new THREE.Group();
  const color = new THREE.Color(s.color);
  const fillMat = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.1, depthWrite: false });
  const edgeMat = new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.95 });
  let spin = null;
  let geom;

  if (s.shape === "db") {
    geom = new THREE.CylinderGeometry(0.4, 0.4, 0.62, 40);
    group.add(new THREE.LineSegments(new THREE.EdgesGeometry(geom, 30), edgeMat));
    // Two inner rings make it read as a stacked database.
    [-0.1, 0.1].forEach((y) => {
      const ring = new THREE.LineLoop(circleGeometry(THREE, 0.4, 40), edgeMat);
      ring.position.y = y;
      group.add(ring);
    });
    group.rotation.x = 0.35;
  } else if (s.shape === "capture") {
    geom = new THREE.IcosahedronGeometry(0.42, 0);
    spin = new THREE.Group();
    spin.add(new THREE.LineSegments(new THREE.EdgesGeometry(geom), edgeMat));
    spin.add(new THREE.Mesh(geom, fillMat));
    group.add(spin);
  } else {
    // An event log: three stacked partitions.
    geom = new THREE.BoxGeometry(0.95, 0.15, 0.5);
    [-0.22, 0, 0.22].forEach((y, i) => {
      const slab = new THREE.Group();
      slab.add(new THREE.LineSegments(new THREE.EdgesGeometry(geom), edgeMat));
      slab.add(new THREE.Mesh(geom, fillMat));
      slab.position.set((i - 1) * 0.06, y, 0);
      group.add(slab);
    });
    group.rotation.x = 0.3;
    group.rotation.y = -0.35;
  }

  if (s.shape === "db") group.add(new THREE.Mesh(geom, fillMat));

  // An invisible sphere is the pointer target, larger than the shape for easy tapping.
  const hit = new THREE.Mesh(
    new THREE.SphereGeometry(0.62, 12, 8),
    new THREE.MeshBasicMaterial({ visible: false })
  );
  hit.userData.id = s.id;
  group.add(hit);

  const glow = new THREE.Sprite(
    new THREE.SpriteMaterial({
      map: glowTex,
      color,
      transparent: true,
      opacity: 0.32,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    })
  );
  glow.scale.set(1.9, 1.9, 1);
  group.add(glow);

  return { group, glow, edges: { material: edgeMat }, hit, spin, pulse: 0 };
}

function circleGeometry(THREE, r, n) {
  const pts = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    pts.push(new THREE.Vector3(Math.cos(a) * r, 0, Math.sin(a) * r));
  }
  return new THREE.BufferGeometry().setFromPoints(pts);
}

function makeGlowTexture(THREE) {
  const c = document.createElement("canvas");
  c.width = c.height = 64;
  const g = c.getContext("2d");
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, "rgba(255,255,255,1)");
  grad.addColorStop(0.25, "rgba(255,255,255,0.5)");
  grad.addColorStop(0.6, "rgba(255,255,255,0.1)");
  grad.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function disposeWorld(world) {
  world.root.traverse((obj) => {
    obj.geometry?.dispose();
    obj.material?.dispose(); // leaves the shared glow texture alone
  });
  world.root.parent?.remove(world.root);
}
