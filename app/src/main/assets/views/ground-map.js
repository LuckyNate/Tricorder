// The map on the ground in AR 3D.
//
// This file draws OpenStreetMap tiles on a real ground plane and hands that
// plane to three.js, which uses the one camera model from core/pose.js. It
// owns only the map picture: the camera, the eye height and the field of view
// come from the model, never from here.
//
// The plane sits at the real ground under the phone, at the true ground size of
// the tiles it carries, so a street edge on the plane lies where the street is.

(() => {
  'use strict';

  if (!window.THREE) throw new Error('AR ground map loaded before Three.js');
  if (!window.WorldModel) throw new Error('AR ground map loaded before the pose model');

  const THREE = window.THREE;
  const WorldModel = window.WorldModel;
  const core = window.TricorderCore;
  const { finite } = core.math;

  const DEG = Math.PI / 180;
  const TILE_ZOOM = 19;
  // Sixteen tiles around the phone: 4 across, 4 down.
  const TILE_SPAN = 4;
  const TILE_PIXELS = 256;
  const TILE_URL = 'https://tile.openstreetmap.org';
  const GROUND_OPACITY = 0.75;
  const WEB_MERCATOR_CIRCUMFERENCE_METERS = 40075016.686;

  function tileXf(longitude, zoom) {
    return ((Number(longitude) + 180) / 360) * Math.pow(2, zoom);
  }

  function tileYf(latitude, zoom) {
    const radians = Number(latitude) * DEG;
    const mercator =
      (1 - Math.log(Math.tan(radians) + 1 / Math.cos(radians)) / Math.PI) / 2;
    return mercator * Math.pow(2, zoom);
  }

  function metresPerPixel(latitude, zoom) {
    return (
      WEB_MERCATOR_CIRCUMFERENCE_METERS * Math.cos(Number(latitude) * DEG)
    ) / (TILE_PIXELS * Math.pow(2, zoom));
  }

  // A block of tiles around the phone, drawn into one picture, with the phone's
  // place inside that picture in metres. Every picture drawn once stays in
  // memory, so crossing a tile edge shows the new picture at once.
  class TileMosaic {
    constructor() {
      this.canvas = document.createElement('canvas');
      this.canvas.width = TILE_SPAN * TILE_PIXELS;
      this.canvas.height = TILE_SPAN * TILE_PIXELS;
      this.context = this.canvas.getContext('2d');
      this.images = new Map();
      this.blockKey = null;
      this.startX = 0;
      this.startY = 0;
      this.zoom = TILE_ZOOM;
      this.centreEast = 0;
      this.centreNorth = 0;
      this.sizeMeters = 0;
      this.drawn = 0;
      this.onTile = null;
    }

    // The phone's own tile sits in the middle of the block, one tile back from
    // the front. The two spare rows and columns go to the side the phone faces,
    // so the far ground lies ahead of the eye instead of behind it.
    blockOf(latitude, longitude) {
      const zoom = TILE_ZOOM;
      const tileX = Math.floor(tileXf(longitude, zoom));
      const tileY = Math.floor(tileYf(latitude, zoom));
      const forward = WorldModel.cameraBasis().forward;
      return {
        zoom,
        startX: forward.x < 0 ? tileX - 2 : tileX - 1,
        startY: forward.z > 0 ? tileY - 2 : tileY - 1
      };
    }

    needsRebuild(latitude, longitude) {
      if (!finite(latitude) || !finite(longitude)) return false;
      const block = this.blockOf(latitude, longitude);
      return this.blockKey !== `${block.zoom}/${block.startX}/${block.startY}`;
    }

    build(latitude, longitude) {
      const block = this.blockOf(latitude, longitude);
      const zoom = block.zoom;
      const xf = tileXf(longitude, zoom);
      const yf = tileYf(latitude, zoom);

      this.zoom = zoom;
      this.startX = block.startX;
      this.startY = block.startY;
      this.blockKey = `${zoom}/${block.startX}/${block.startY}`;

      const canvasSize = TILE_SPAN * TILE_PIXELS;
      const scale = metresPerPixel(latitude, zoom);
      const phoneX = (xf - this.startX) * TILE_PIXELS;
      const phoneY = (yf - this.startY) * TILE_PIXELS;
      const centre = canvasSize / 2;

      this.centreEast = -((phoneX - centre) * scale);
      this.centreNorth = (phoneY - centre) * scale;
      this.sizeMeters = canvasSize * scale;

      this.paint();
    }

    // Draw every tile of the block that is already in memory. A tile that is
    // still loading draws itself when it arrives.
    paint() {
      const canvasSize = TILE_SPAN * TILE_PIXELS;
      this.context.clearRect(0, 0, canvasSize, canvasSize);
      this.drawn = 0;

      for (let row = 0; row < TILE_SPAN; row += 1) {
        for (let column = 0; column < TILE_SPAN; column += 1) {
          const image = this.tileImage(this.startX + column, this.startY + row, this.zoom);
          if (!image.complete || image.naturalWidth === 0) continue;
          this.context.drawImage(
            image,
            column * TILE_PIXELS,
            row * TILE_PIXELS,
            TILE_PIXELS,
            TILE_PIXELS
          );
          this.drawn += 1;
        }
      }

      if (typeof this.onTile === 'function') this.onTile();
    }

    tileImage(tileX, tileY, zoom) {
      const key = `${zoom}/${tileX}/${tileY}`;
      const kept = this.images.get(key);
      if (kept) return kept;

      const image = new Image();
      image.crossOrigin = 'anonymous';
      image.onload = () => this.paint();
      // A tile that failed is not kept, so the next block tries it again.
      image.onerror = () => this.images.delete(key);
      image.src = `${TILE_URL}/${zoom}/${tileX}/${tileY}.png`;
      this.images.set(key, image);
      return image;
    }
  }

  class GroundMap {
    constructor(panel) {
      this.panel = panel || null;
      this.active = false;
      this.mosaic = new TileMosaic();
      this.mesh = null;
      this.texture = null;
      this.renderer = null;
      this.scene = null;
      this.camera = null;
      this.canvas = null;
      this.lastRenderAt = 0;
      this.failed = false;

      this.mount();
    }

    mount() {
      if (!this.panel || !this.panel.parentNode) return;

      this.canvas = document.createElement('canvas');
      this.canvas.className = 'ar3dGround';
      this.canvas.setAttribute('aria-hidden', 'true');

      const overlay = this.panel.querySelector('#ar3dCanvas');
      this.panel.insertBefore(this.canvas, overlay || null);

      try {
        this.renderer = new THREE.WebGLRenderer({
          canvas: this.canvas,
          alpha: true,
          antialias: true
        });
      } catch (_) {
        this.failed = true;
        return;
      }

      this.renderer.setClearColor(0x000000, 0);
      this.renderer.setPixelRatio(1);

      this.scene = new THREE.Scene();
      this.camera = new THREE.PerspectiveCamera(60, 1, 0.1, 5000);
      this.camera.matrixAutoUpdate = true;

      this.texture = new THREE.CanvasTexture(this.mosaic.canvas);
      if ('colorSpace' in this.texture && THREE.SRGBColorSpace) {
        this.texture.colorSpace = THREE.SRGBColorSpace;
      }

      const material = new THREE.MeshBasicMaterial({
        map: this.texture,
        transparent: true,
        opacity: GROUND_OPACITY,
        depthWrite: false,
        side: THREE.DoubleSide
      });

      // The plane lies flat, with the picture top pointing north. Three.js holds
      // the scene in a right-handed frame, so north is passed in negated.
      this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material);
      this.mesh.rotation.x = -Math.PI / 2;
      this.mesh.visible = false;
      this.scene.add(this.mesh);

      this.mosaic.onTile = () => {
        this.texture.needsUpdate = true;
        this.placeMesh();
      };
    }

    setActive(active) {
      this.active = Boolean(active);
      if (!this.active && this.mesh) this.mesh.visible = false;
    }

    // The plane must sit where its tiles belong, with the phone's place inside
    // the picture at the phone's real place on the Earth.
    placeMesh() {
      if (!this.mesh) return;
      const mosaic = this.mosaic;
      if (!mosaic.sizeMeters || mosaic.drawn === 0) {
        this.mesh.visible = false;
        return;
      }

      this.mesh.scale.set(mosaic.sizeMeters, mosaic.sizeMeters, 1);
      this.mesh.position.set(
        mosaic.centreEast,
        -WorldModel.eyeHeightMeters(),
        -mosaic.centreNorth
      );
      this.mesh.visible = true;
    }

    update(latitude, longitude) {
      if (this.failed) return;
      if (!finite(latitude) || !finite(longitude)) {
        if (this.mesh) this.mesh.visible = false;
        return;
      }
      if (!this.mosaic.needsRebuild(latitude, longitude)) return;
      this.mosaic.build(latitude, longitude);
    }

    render(now = 0) {
      if (!this.active || this.failed || !this.renderer) return;
      if (!this.mesh || !this.mesh.visible) return;

      const rect = this.canvas.getBoundingClientRect();
      const width = Math.max(1, Math.round(rect.width || 0));
      const height = Math.max(1, Math.round(rect.height || 0));
      if (!width || !height) return;

      const ratio = Math.min(window.devicePixelRatio || 1, 2);

      this.renderer.setSize(Math.round(width * ratio), Math.round(height * ratio), false);

      const focal = Math.max(1, WorldModel.focalPixels());
      const view = WorldModel.viewSize();
      const fieldOfView = (2 * Math.atan(view.height / (2 * focal))) / DEG;

      this.camera.aspect = width / height;
      this.camera.fov = Math.max(1, Math.min(179, fieldOfView));
      this.camera.updateProjectionMatrix();

      // The model gives east, up and north. Three.js wants a right-handed frame,
      // so north becomes -z here. This is the one place that switch happens.
      const basis = WorldModel.cameraBasis();
      const right = new THREE.Vector3(basis.right.x, basis.right.y, -basis.right.z);
      const up = new THREE.Vector3(basis.up.x, basis.up.y, -basis.up.z);
      const back = new THREE.Vector3(-basis.forward.x, -basis.forward.y, basis.forward.z);
      const rotation = new THREE.Matrix4().makeBasis(right, up, back);
      this.camera.quaternion.setFromRotationMatrix(rotation);
      this.camera.position.set(0, 0, 0);
      this.camera.updateMatrixWorld();

      this.lastRenderAt = now;
      this.renderer.render(this.scene, this.camera);
    }
  }

  window.GroundMap = GroundMap;
})();
