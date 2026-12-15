"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import type { KanbanStage } from "@/domain/kanban";
import {
  ageWords,
  boardHref,
  DEFAULT_SHAPE,
  exceptionTray,
  FLOW_STAGES,
  flowParticleCount,
  funnelSegments,
  radiusAtY,
  seeded,
  STUCK_HEX,
  stuckParticleCount,
  stuckToneOf,
  TONE_HEX,
  type FunnelStageInput,
} from "@/domain/funnel";
import { STAGE_HEX } from "@/components/board/stage-style";

/*
 * The 3D funnel (three.js, loaded on demand: only this component imports it, inside an
 * effect, so it ships as its own chunk for /funnel only). Rings from New (wide, top) to
 * Delivered (narrow, bottom); Exception is a tray beside the spout. Stuck cards are glowing
 * spheres caught in their ring (red, amber for pre-order hold); healthy cards flow down.
 *
 * Mouse: hover a ring for its numbers, click to open it on the board, drag to turn.
 * Touch: tap a ring for its numbers, tap it again (or the link) to open it, drag to turn.
 * Keyboard: arrow up / down picks a ring, left / right turns, Enter opens it.
 * The parent only mounts this when WebGL works and reduced motion is off; any failure calls
 * onUnavailable so the parent shows the flat funnel instead. No network requests.
 */

const ORDER: KanbanStage[] = [...FLOW_STAGES, "exception"];

interface Props {
  stages: FunnelStageInput[];
  onUnavailable: () => void;
}

interface SceneApi {
  setActive: (stage: KanbanStage | null) => void;
  turn: (radians: number) => void;
}

export function Funnel3D({ stages, onUnavailable }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const apiRef = useRef<SceneApi | null>(null);
  const router = useRouter();
  const [active, setActive] = useState<KanbanStage | null>(null);
  const [ready, setReady] = useState(false);
  // Latest values for the scene's event handlers (the scene is built once per data change).
  const live = useRef({ active, router, onUnavailable });
  live.current = { active, router, onUnavailable };

  const key = JSON.stringify(stages.map((s) => [s.stage, s.total, s.stuck]));

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;
    let cleanup: (() => void) | null = null;

    import("three")
      .then((THREE) => {
        if (disposed) return;
        cleanup = build(THREE, host);
        setReady(true);
      })
      .catch(() => {
        if (!disposed) live.current.onUnavailable();
      });

    function build(T: typeof import("three"), el: HTMLDivElement): () => void {
      const byStage = new Map(stages.map((s) => [s.stage, s]));
      const shape = DEFAULT_SHAPE;
      const segments = funnelSegments(stages, shape);
      const maxFlow = Math.max(0, ...segments.map((sg) => byStage.get(sg.stage)?.total ?? 0));

      let renderer: import("three").WebGLRenderer;
      try {
        renderer = new T.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "low-power" });
      } catch {
        live.current.onUnavailable();
        return () => {};
      }
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.setClearColor(0x000000, 0);
      const canvas = renderer.domElement;
      canvas.setAttribute("aria-hidden", "true");
      canvas.style.display = "block";
      canvas.style.width = "100%";
      canvas.style.height = "100%";
      canvas.style.touchAction = "pan-y";
      el.appendChild(canvas);

      const scene = new T.Scene();
      const camera = new T.PerspectiveCamera(34, 1, 0.1, 100);
      scene.add(new T.HemisphereLight(0xffffff, 0xd9d9e3, 1.8));
      const sun = new T.DirectionalLight(0xffffff, 1.6);
      sun.position.set(3, 7, 6);
      scene.add(sun);

      const funnel = new T.Group();
      funnel.rotation.x = 0.1;
      scene.add(funnel);

      // ---- rings
      interface Ring {
        stage: KanbanStage;
        mesh: import("three").Mesh;
        material: import("three").MeshStandardMaterial;
        rim: import("three").MeshBasicMaterial;
        base: number;
      }
      const rings: Ring[] = [];
      for (const sg of segments) {
        const s = byStage.get(sg.stage);
        const color = new T.Color(STAGE_HEX[sg.stage] ?? TONE_HEX[s?.tone ?? "neutral"]);
        const material = new T.MeshStandardMaterial({ color, transparent: true, opacity: 0.32, side: T.DoubleSide, roughness: 0.45, metalness: 0.05, depthWrite: false, emissive: color, emissiveIntensity: 0.05 });
        const mesh = new T.Mesh(new T.CylinderGeometry(sg.topRadius, sg.bottomRadius, sg.height, 64, 1, true), material);
        mesh.position.y = sg.y;
        mesh.userData.stage = sg.stage;
        funnel.add(mesh);
        const rim = new T.MeshBasicMaterial({ color, transparent: true, opacity: 0.85 });
        const torus = new T.Mesh(new T.TorusGeometry(sg.topRadius, 0.018, 8, 96), rim);
        torus.rotation.x = Math.PI / 2;
        torus.position.y = sg.y + sg.height / 2;
        funnel.add(torus);
        rings.push({ stage: sg.stage, mesh, material, rim, base: 0.32 });
      }

      // ---- exception tray, beside the spout (not part of the turning funnel)
      const exc = byStage.get("exception");
      const tray = exceptionTray(exc?.total ?? 0, maxFlow);
      const trayGroup = new T.Group();
      trayGroup.position.set(shape.bottomRadius + 1.35, -shape.height / 2 - 0.05, 0.4);
      scene.add(trayGroup);
      {
        const color = new T.Color(TONE_HEX.red);
        const material = new T.MeshStandardMaterial({ color, transparent: true, opacity: 0.3, side: T.DoubleSide, roughness: 0.45, depthWrite: false, emissive: color, emissiveIntensity: 0.05 });
        const mesh = new T.Mesh(new T.CylinderGeometry(tray.radius, tray.radius * 0.82, tray.height, 48, 1, true), material);
        mesh.userData.stage = "exception";
        trayGroup.add(mesh);
        const floor = new T.Mesh(new T.CircleGeometry(tray.radius * 0.82, 48), new T.MeshStandardMaterial({ color, transparent: true, opacity: 0.25, depthWrite: false }));
        floor.rotation.x = -Math.PI / 2;
        floor.position.y = -tray.height / 2;
        trayGroup.add(floor);
        const rim = new T.MeshBasicMaterial({ color, transparent: true, opacity: 0.85 });
        const torus = new T.Mesh(new T.TorusGeometry(tray.radius, 0.018, 8, 64), rim);
        torus.rotation.x = Math.PI / 2;
        torus.position.y = tray.height / 2;
        trayGroup.add(torus);
        rings.push({ stage: "exception", mesh, material, rim, base: 0.3 });
      }

      // ---- stuck spheres with a soft glow
      const glowCanvas = document.createElement("canvas");
      glowCanvas.width = glowCanvas.height = 64;
      const g = glowCanvas.getContext("2d");
      if (g) {
        const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
        grad.addColorStop(0, "rgba(255,255,255,1)");
        grad.addColorStop(0.35, "rgba(255,255,255,0.45)");
        grad.addColorStop(1, "rgba(255,255,255,0)");
        g.fillStyle = grad;
        g.fillRect(0, 0, 64, 64);
      }
      const glowTexture = new T.CanvasTexture(glowCanvas);
      const sphereGeo = new T.SphereGeometry(0.085, 16, 12);
      const sphereMat = {
        red: new T.MeshStandardMaterial({ color: STUCK_HEX.red, emissive: STUCK_HEX.red, emissiveIntensity: 0.9, roughness: 0.3 }),
        amber: new T.MeshStandardMaterial({ color: STUCK_HEX.amber, emissive: STUCK_HEX.amber, emissiveIntensity: 0.9, roughness: 0.3 }),
      };
      const glowMat = {
        red: new T.SpriteMaterial({ map: glowTexture, color: STUCK_HEX.red, blending: T.AdditiveBlending, transparent: true, depthWrite: false, opacity: 0.8 }),
        amber: new T.SpriteMaterial({ map: glowTexture, color: STUCK_HEX.amber, blending: T.AdditiveBlending, transparent: true, depthWrite: false, opacity: 0.8 }),
      };
      interface Stuck {
        obj: import("three").Object3D;
        y: number;
        phase: number;
      }
      const stuckDots: Stuck[] = [];
      const addStuck = (parent: import("three").Object3D, tone: "red" | "amber", x: number, y: number, z: number, phase: number) => {
        const dot = new T.Group();
        dot.add(new T.Mesh(sphereGeo, sphereMat[tone]));
        const glow = new T.Sprite(glowMat[tone]);
        glow.scale.setScalar(0.42);
        dot.add(glow);
        dot.position.set(x, y, z);
        parent.add(dot);
        stuckDots.push({ obj: dot, y, phase });
      };
      segments.forEach((sg, i) => {
        const s = byStage.get(sg.stage);
        const n = stuckParticleCount(s?.stuck ?? 0);
        const rnd = seeded(i + 1);
        const tone = stuckToneOf(sg.stage);
        for (let k = 0; k < n; k++) {
          const y = sg.y + (rnd() - 0.5) * Math.max(0, sg.height - 0.2);
          const r = radiusAtY(y, shape) * (0.25 + 0.5 * rnd());
          const a = rnd() * Math.PI * 2;
          addStuck(funnel, tone, Math.cos(a) * r, y, Math.sin(a) * r, rnd() * Math.PI * 2);
        }
      });
      {
        const n = stuckParticleCount(exc?.stuck ?? 0, 16);
        const rnd = seeded(99);
        for (let k = 0; k < n; k++) {
          const r = tray.radius * 0.6 * Math.sqrt(rnd());
          const a = rnd() * Math.PI * 2;
          addStuck(trayGroup, "red", Math.cos(a) * r, -tray.height / 2 + 0.09, Math.sin(a) * r, rnd() * Math.PI * 2);
        }
      }

      // ---- healthy flow
      const flowN = flowParticleCount(stages);
      const flowPos = new Float32Array(flowN * 3);
      const flow = Array.from({ length: flowN }, (_, k) => {
        const rnd = seeded(1000 + k);
        return { t: rnd(), a: rnd() * Math.PI * 2, f: 0.2 + 0.6 * rnd(), speed: 0.045 + 0.03 * rnd() };
      });
      const flowGeo = new T.BufferGeometry();
      flowGeo.setAttribute("position", new T.BufferAttribute(flowPos, 3));
      const flowMat = new T.PointsMaterial({ color: 0x10b981, size: 0.2, transparent: true, opacity: 0.9, depthWrite: false, map: glowTexture, alphaTest: 0.02 });
      const points = new T.Points(flowGeo, flowMat);
      if (flowN > 0) funnel.add(points);
      const placeFlow = () => {
        for (let k = 0; k < flowN; k++) {
          const p = flow[k];
          const y = shape.height / 2 - p.t * shape.height;
          const r = radiusAtY(y, shape) * p.f;
          flowPos[k * 3] = Math.cos(p.a) * r;
          flowPos[k * 3 + 1] = y;
          flowPos[k * 3 + 2] = Math.sin(p.a) * r;
        }
        flowGeo.attributes.position.needsUpdate = true;
      };
      placeFlow();

      // ---- sizing
      const fit = () => {
        const w = Math.max(1, el.clientWidth);
        const h = Math.max(1, el.clientHeight);
        renderer.setSize(w, h, false);
        camera.aspect = w / h;
        // Keep the whole funnel (and the tray) in view on narrow screens.
        const needWidth = (shape.topRadius + 0.4) * 2;
        const needHeight = shape.height + 1.6;
        const vFov = (camera.fov * Math.PI) / 180;
        const distH = needHeight / 2 / Math.tan(vFov / 2);
        const distW = needWidth / 2 / (Math.tan(vFov / 2) * camera.aspect);
        const dist = Math.max(distH, distW) + 1.2;
        camera.position.set(0, dist * 0.14, dist);
        camera.lookAt(0, -0.15, 0);
        camera.updateProjectionMatrix();
      };
      fit();
      const ro = new ResizeObserver(fit);
      ro.observe(el);

      // ---- highlight
      let activeStage: KanbanStage | null = null;
      const setActiveStage = (stage: KanbanStage | null) => {
        activeStage = stage;
        for (const r of rings) {
          const on = r.stage === stage;
          r.material.opacity = on ? 0.62 : stage ? r.base * 0.75 : r.base;
          r.material.emissiveIntensity = on ? 0.35 : 0.05;
          r.rim.opacity = on ? 1 : 0.85;
        }
      };

      // ---- pointer: hover, click / tap, drag to turn
      const raycaster = new T.Raycaster();
      const ndc = new T.Vector2();
      const hitMeshes = rings.map((r) => r.mesh);
      const pick = (ev: PointerEvent): KanbanStage | null => {
        const rect = canvas.getBoundingClientRect();
        ndc.set(((ev.clientX - rect.left) / rect.width) * 2 - 1, -((ev.clientY - rect.top) / rect.height) * 2 + 1);
        raycaster.setFromCamera(ndc, camera);
        const hit = raycaster.intersectObjects(hitMeshes, false)[0];
        return (hit?.object.userData.stage as KanbanStage | undefined) ?? null;
      };
      let drag: { id: number; x: number; y: number; moved: boolean } | null = null;
      let hovering = false;
      let lastInput = 0;
      const onDown = (ev: PointerEvent) => {
        drag = { id: ev.pointerId, x: ev.clientX, y: ev.clientY, moved: false };
        lastInput = performance.now();
      };
      const onMove = (ev: PointerEvent) => {
        lastInput = performance.now();
        if (drag && drag.id === ev.pointerId) {
          const dx = ev.clientX - drag.x;
          const dy = ev.clientY - drag.y;
          if (!drag.moved && Math.hypot(dx, dy) > 5) {
            drag.moved = true;
            try {
              canvas.setPointerCapture(ev.pointerId);
            } catch {
              /* ignore */
            }
          }
          if (drag.moved) {
            funnel.rotation.y += dx * 0.01;
            funnel.rotation.x = Math.min(0.6, Math.max(-0.3, funnel.rotation.x + dy * 0.004));
            drag.x = ev.clientX;
            drag.y = ev.clientY;
          }
          return;
        }
        if (ev.pointerType === "mouse") {
          const st = pick(ev);
          hovering = !!st;
          canvas.style.cursor = st ? "pointer" : "grab";
          if (st !== live.current.active) setActive(st);
        }
      };
      const onUp = (ev: PointerEvent) => {
        const d = drag;
        drag = null;
        if (!d || d.id !== ev.pointerId || d.moved) return;
        const st = pick(ev);
        if (!st) {
          if (ev.pointerType !== "mouse") setActive(null);
          return;
        }
        const s = byStage.get(st);
        if (ev.pointerType === "mouse" || live.current.active === st) live.current.router.push(boardHref(st, s?.stuck ?? 0));
        else setActive(st);
      };
      const onLeave = () => {
        hovering = false;
        if (!drag) canvas.style.cursor = "grab";
      };
      const onCancel = () => {
        drag = null;
      };
      canvas.style.cursor = "grab";
      canvas.addEventListener("pointerdown", onDown);
      canvas.addEventListener("pointermove", onMove);
      canvas.addEventListener("pointerup", onUp);
      canvas.addEventListener("pointerleave", onLeave);
      canvas.addEventListener("pointercancel", onCancel);
      const onLost = (ev: Event) => {
        ev.preventDefault();
        live.current.onUnavailable();
      };
      canvas.addEventListener("webglcontextlost", onLost);

      // ---- animation (paused while off screen; the browser pauses it in background tabs)
      let visible = true;
      const io = new IntersectionObserver((entries) => {
        visible = entries.some((e) => e.isIntersecting);
      });
      io.observe(el);
      let raf = 0;
      let last = performance.now();
      const tick = (now: number) => {
        raf = requestAnimationFrame(tick);
        const dt = Math.min(0.05, (now - last) / 1000);
        last = now;
        if (!visible) return;
        const idle = !drag && !hovering && !activeStage && now - lastInput > 2500;
        if (idle) funnel.rotation.y += dt * 0.18;
        trayGroup.rotation.y += dt * 0.3;
        const tSec = now / 1000;
        for (const sd of stuckDots) {
          sd.obj.position.y = sd.y + Math.sin(tSec * 1.6 + sd.phase) * 0.03;
          const pulse = 0.36 + Math.sin(tSec * 2.4 + sd.phase) * 0.08;
          (sd.obj.children[1] as import("three").Sprite).scale.setScalar(pulse);
        }
        for (const p of flow) {
          const r = radiusAtY(shape.height / 2 - p.t * shape.height, shape);
          p.t += p.speed * dt;
          p.a += (dt * 0.5) / Math.max(0.3, r);
          if (p.t > 1) p.t -= 1;
        }
        if (flowN > 0) placeFlow();
        renderer.render(scene, camera);
      };
      raf = requestAnimationFrame(tick);

      apiRef.current = {
        setActive: setActiveStage,
        turn: (rad) => {
          lastInput = performance.now();
          funnel.rotation.y += rad;
        },
      };
      setActiveStage(live.current.active);

      return () => {
        cancelAnimationFrame(raf);
        ro.disconnect();
        io.disconnect();
        canvas.removeEventListener("pointerdown", onDown);
        canvas.removeEventListener("pointermove", onMove);
        canvas.removeEventListener("pointerup", onUp);
        canvas.removeEventListener("pointerleave", onLeave);
        canvas.removeEventListener("pointercancel", onCancel);
        canvas.removeEventListener("webglcontextlost", onLost);
        apiRef.current = null;
        const seen = new Set<{ dispose: () => void }>();
        scene.traverse((o) => {
          const m = o as import("three").Mesh;
          if (m.geometry) seen.add(m.geometry);
          const mats = m.material ? (Array.isArray(m.material) ? m.material : [m.material]) : [];
          for (const mt of mats) seen.add(mt);
        });
        for (const d of seen) d.dispose();
        glowTexture.dispose();
        renderer.dispose();
        renderer.forceContextLoss();
        canvas.remove();
      };
    }

    return () => {
      disposed = true;
      cleanup?.();
    };
    // Rebuild only when the numbers change (`key`); handlers read the latest props via `live`.
  }, [key]);

  useEffect(() => {
    apiRef.current?.setActive(active);
  }, [active]);

  const current = active ? stages.find((s) => s.stage === active) : null;
  const onKeyDown = (e: React.KeyboardEvent) => {
    const i = active ? ORDER.indexOf(active) : -1;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const n = ORDER.length;
      const next = e.key === "ArrowDown" ? (i + 1) % n : i <= 0 ? n - 1 : i - 1;
      setActive(ORDER[next]);
    } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      apiRef.current?.turn(e.key === "ArrowLeft" ? -0.25 : 0.25);
    } else if (e.key === "Enter" && current) {
      e.preventDefault();
      router.push(boardHref(current.stage, current.stuck));
    } else if (e.key === "Escape") {
      setActive(null);
    }
  };

  const oldest = current ? ageWords(current.oldestStuckHours) : null;
  return (
    <div className="relative">
      <div
        ref={hostRef}
        tabIndex={0}
        role="group"
        aria-roledescription="3D funnel"
        aria-label="Funnel by stage. Arrow up and down pick a stage, left and right turn the funnel, Enter opens the stage on the board."
        onKeyDown={onKeyDown}
        className="h-[420px] w-full overflow-hidden rounded-xl bg-[radial-gradient(ellipse_at_50%_40%,#34334a_0%,#1d1d27_55%,#141419_100%)] focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 sm:h-[520px]"
      />
      {!ready && <p className="pointer-events-none absolute inset-0 flex items-center justify-center text-sm text-white/70">Building the funnel…</p>}
      <div aria-live="polite" className="pointer-events-none absolute left-3 top-3 max-w-[min(18rem,calc(100%-1.5rem))]">
        {current ? (
          <div className="pointer-events-auto rounded-lg border border-line bg-surface/95 p-3 text-sm shadow-sm">
            <div className="font-semibold text-ink">{current.label}</div>
            <div className="tabular mt-1 text-ink-3">
              {current.total} {current.total === 1 ? "card" : "cards"}
              {current.stage !== "delivered" && (
                <>
                  {" · "}
                  <span className={current.stuck ? (stuckToneOf(current.stage) === "amber" ? "font-semibold text-[#8a5300]" : "font-semibold text-[#a1231f]") : ""}>{current.stuck} stuck</span>
                </>
              )}
            </div>
            {oldest && <div className="tabular text-xs text-muted">Oldest stuck: {oldest}</div>}
            <Link href={boardHref(current.stage, current.stuck)} className="mt-1.5 inline-block text-xs font-medium text-link hover:underline">
              Open on the board →
            </Link>
          </div>
        ) : (
          <p className="rounded-md bg-black/30 px-2 py-1 text-xs text-white/80">Point at or tap a ring to see its numbers. Drag to turn.</p>
        )}
      </div>
    </div>
  );
}
