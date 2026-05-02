import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

// MediaPipe Pose 33 landmark connections
const POSE_CONNECTIONS = [
  [11,12],[11,13],[13,15],[12,14],[14,16], // arms
  [11,23],[12,24],[23,24],                  // torso
  [23,25],[25,27],[24,26],[26,28],          // legs
  [27,29],[27,31],[28,30],[28,32],          // feet
  [15,17],[15,19],[15,21],[16,18],[16,20],[16,22], // hands
  [0,1],[1,2],[2,3],[3,7],[0,4],[4,5],[5,6],[6,8],[9,10], // face
];

const JOINT_COLORS = {
  left: new THREE.Color(0x00ddaa),   // green-cyan for left side
  right: new THREE.Color(0x4488ff),  // blue for right side
  center: new THREE.Color(0xffaa00), // orange for center
};

const JOINT_NAMES = [
  'nose','left_eye_inner','left_eye','left_eye_outer','right_eye_inner','right_eye','right_eye_outer',
  'left_ear','right_ear','mouth_left','mouth_right',
  'left_shoulder','right_shoulder','left_elbow','right_elbow','left_wrist','right_wrist',
  'left_pinky','right_pinky','left_index','right_index','left_thumb','right_thumb',
  'left_hip','right_hip','left_knee','right_knee','left_ankle','right_ankle',
  'left_heel','right_heel','left_foot_index','right_foot_index',
];

export class SkeletonRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.showGrid = true;
    this.showTrail = false;
    this.trailLength = 30;
    this.trailData = [];
    this.landmarks3D = null;

    this._initRenderer();
    this._initScene();
    this._initCamera();
    this._initControls();
    this._initSkeleton();
    this._initGrid();
    this._animate();
  }

  _initRenderer() {
    this.renderer = new THREE.WebGLRenderer({ canvas: this.canvas, antialias: true, alpha: false });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.1;
    this._resize();
    window.addEventListener('resize', () => this._resize());
  }

  _initScene() {
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x060612);
    this.scene.fog = new THREE.FogExp2(0x060612, 0.3);

    const ambient = new THREE.AmbientLight(0x445566, 0.8);
    this.scene.add(ambient);
    const dirLight = new THREE.DirectionalLight(0xffeedd, 1.2);
    dirLight.position.set(3, 5, 3);
    this.scene.add(dirLight);
    const backLight = new THREE.PointLight(0x00ccaa, 0.6, 10);
    backLight.position.set(-2, 3, -2);
    this.scene.add(backLight);
  }

  _initCamera() {
    const aspect = this.canvas.clientWidth / this.canvas.clientHeight;
    this.camera = new THREE.PerspectiveCamera(50, aspect, 0.01, 50);
    this.camera.position.set(0, 1, 3);
    this.camera.lookAt(0, 0.8, 0);
  }

  _initControls() {
    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.1;
    this.controls.target.set(0, 0.8, 0);
    this.controls.minDistance = 0.5;
    this.controls.maxDistance = 10;
  }

  _initSkeleton() {
    // Joint spheres
    this.jointMeshes = [];
    const jointGeo = new THREE.SphereGeometry(0.015, 12, 8);

    for (let i = 0; i < 33; i++) {
      const name = JOINT_NAMES[i] || `joint_${i}`;
      const isLeft = name.startsWith('left');
      const isRight = name.startsWith('right');
      const color = isLeft ? JOINT_COLORS.left : isRight ? JOINT_COLORS.right : JOINT_COLORS.center;

      const mat = new THREE.MeshStandardMaterial({
        color, emissive: color, emissiveIntensity: 0.5,
        roughness: 0.3, metalness: 0.2,
      });
      const mesh = new THREE.Mesh(jointGeo, mat);
      mesh.visible = false;
      mesh.userData.jointIndex = i;
      mesh.userData.jointName = name;
      this.scene.add(mesh);
      this.jointMeshes.push(mesh);
    }

    // Bone lines
    this.boneMaterial = new THREE.LineBasicMaterial({
      color: 0x00ccaa, transparent: true, opacity: 0.6, linewidth: 2,
    });
    this.boneLines = [];
    for (const [a, b] of POSE_CONNECTIONS) {
      const geo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(), new THREE.Vector3(),
      ]);
      const line = new THREE.Line(geo, this.boneMaterial);
      line.visible = false;
      this.scene.add(line);
      this.boneLines.push({ line, a, b });
    }

    // Trail lines
    this.trailGroup = new THREE.Group();
    this.scene.add(this.trailGroup);
  }

  _initGrid() {
    this.gridHelper = new THREE.GridHelper(4, 20, 0x152535, 0x0d1520);
    this.scene.add(this.gridHelper);

    // Ground glow ring
    const ringGeo = new THREE.RingGeometry(0.4, 0.42, 64);
    const ringMat = new THREE.MeshBasicMaterial({ color: 0x00ccaa, transparent: true, opacity: 0.15, side: THREE.DoubleSide });
    const ring = new THREE.Mesh(ringGeo, ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.001;
    this.scene.add(ring);
  }

  _resize() {
    const parent = this.canvas.parentElement;
    if (!parent) return;
    const w = parent.clientWidth;
    const h = parent.clientHeight - 36; // minus title bar
    this.canvas.width = w;
    this.canvas.height = Math.max(h, 100);
    this.renderer.setSize(w, Math.max(h, 100));
    if (this.camera) {
      this.camera.aspect = w / Math.max(h, 100);
      this.camera.updateProjectionMatrix();
    }
  }

  updatePose(landmarks) {
    if (!landmarks || landmarks.length < 33) return;
    this.landmarks3D = landmarks;

    const LERP = 0.4; // 3D position lerp factor (lower = smoother but laggier)

    // Update joints — MediaPipe coordinates: x right, y down, z toward camera
    // Convert: flip Y, keep X, flip Z — with smooth lerping
    for (let i = 0; i < 33 && i < landmarks.length; i++) {
      const lm = landmarks[i];
      const mesh = this.jointMeshes[i];
      const tx = (lm.x - 0.5) * 2;
      const ty = -(lm.y - 0.5) * 2 + 0.8;
      const tz = -(lm.z || 0) * 2;

      if (mesh.visible) {
        // Lerp to target for smooth motion
        mesh.position.x += (tx - mesh.position.x) * LERP;
        mesh.position.y += (ty - mesh.position.y) * LERP;
        mesh.position.z += (tz - mesh.position.z) * LERP;
      } else {
        // First appearance — snap directly
        mesh.position.set(tx, ty, tz);
      }
      mesh.visible = (lm.visibility === undefined || lm.visibility > 0.3);
    }

    // Update bones
    for (const bone of this.boneLines) {
      const posA = this.jointMeshes[bone.a].position;
      const posB = this.jointMeshes[bone.b].position;
      const positions = bone.line.geometry.attributes.position;
      positions.setXYZ(0, posA.x, posA.y, posA.z);
      positions.setXYZ(1, posB.x, posB.y, posB.z);
      positions.needsUpdate = true;
      bone.line.visible = this.jointMeshes[bone.a].visible && this.jointMeshes[bone.b].visible;
    }

    // Trail
    if (this.showTrail) {
      this._updateTrail(landmarks);
    }
  }

  _updateTrail(landmarks) {
    // Track wrist positions for trail
    const leftWrist = landmarks[15];
    const rightWrist = landmarks[16];
    if (!leftWrist || !rightWrist) return;

    this.trailData.push({
      left: new THREE.Vector3((leftWrist.x - 0.5) * 2, -(leftWrist.y - 0.5) * 2 + 0.8, -(leftWrist.z || 0) * 2),
      right: new THREE.Vector3((rightWrist.x - 0.5) * 2, -(rightWrist.y - 0.5) * 2 + 0.8, -(rightWrist.z || 0) * 2),
    });

    if (this.trailData.length > this.trailLength) {
      this.trailData.shift();
    }

    // Clear old trails
    while (this.trailGroup.children.length > 0) {
      const c = this.trailGroup.children[0];
      c.geometry.dispose();
      this.trailGroup.remove(c);
    }

    // Draw new trails
    if (this.trailData.length > 2) {
      const leftPoints = this.trailData.map(d => d.left);
      const rightPoints = this.trailData.map(d => d.right);

      const leftGeo = new THREE.BufferGeometry().setFromPoints(leftPoints);
      const leftLine = new THREE.Line(leftGeo, new THREE.LineBasicMaterial({ color: 0x00ffaa, transparent: true, opacity: 0.4 }));
      this.trailGroup.add(leftLine);

      const rightGeo = new THREE.BufferGeometry().setFromPoints(rightPoints);
      const rightLine = new THREE.Line(rightGeo, new THREE.LineBasicMaterial({ color: 0x4488ff, transparent: true, opacity: 0.4 }));
      this.trailGroup.add(rightLine);
    }
  }

  setView(name) {
    const views = {
      perspective: { pos: [0, 1, 3], target: [0, 0.8, 0] },
      front: { pos: [0, 0.8, 3], target: [0, 0.8, 0] },
      side: { pos: [3, 0.8, 0], target: [0, 0.8, 0] },
      top: { pos: [0, 4, 0.01], target: [0, 0, 0] },
    };
    const v = views[name];
    if (!v) return;
    const startPos = this.camera.position.clone();
    const endPos = new THREE.Vector3(...v.pos);
    const startTarget = this.controls.target.clone();
    const endTarget = new THREE.Vector3(...v.target);
    const startTime = performance.now();

    this.controls.enabled = false;
    const anim = () => {
      let t = Math.min((performance.now() - startTime) / 500, 1);
      t = 1 - (1 - t) * (1 - t); // easeOut
      this.camera.position.lerpVectors(startPos, endPos, t);
      this.controls.target.lerpVectors(startTarget, endTarget, t);
      if (t < 1) requestAnimationFrame(anim);
      else this.controls.enabled = true;
    };
    requestAnimationFrame(anim);
  }

  resetView() { this.setView('perspective'); }
  toggleGrid() { this.gridHelper.visible = !this.gridHelper.visible; }
  toggleTrail() { this.showTrail = !this.showTrail; if (!this.showTrail) this.trailData = []; }

  getJointPosition(index) {
    if (index >= 0 && index < this.jointMeshes.length) {
      return this.jointMeshes[index].position;
    }
    return null;
  }

  _animate() {
    requestAnimationFrame(() => this._animate());
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  }
}

export { JOINT_NAMES, POSE_CONNECTIONS };
