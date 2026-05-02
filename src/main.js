import './style.css';
import { SkeletonRenderer, JOINT_NAMES } from './engine/SkeletonRenderer.js';
import { MotionAnalyzer } from './engine/MotionAnalyzer.js';
import { Chart, registerables } from 'chart.js';
Chart.register(...registerables);

// ═══════════════════════════════════
// Core Instances
// ═══════════════════════════════════
const skeleton = new SkeletonRenderer(document.getElementById('canvas3D'));
const analyzer = new MotionAnalyzer();

// ═══════════════════════════════════
// State
// ═══════════════════════════════════
let isTracking = false;
let isRecording = false;
let poseLandmarker = null;
let stream = null;
let selectedJoint = 'leftKnee';
let frameCount = 0;
let trackFace = false;
let trackHands = false;

const videoEl = document.getElementById('videoInput');
const canvas2D = document.getElementById('canvas2D');
const ctx2D = canvas2D.getContext('2d');

// ═══════════════════════════════════
// Smoothing (EMA filter)
// ═══════════════════════════════════
let smoothedLandmarks = null;
const SMOOTH_FACTOR = 0.35; // 0 = full smooth (laggy), 1 = no smooth (jittery)

function smoothLandmarks(raw) {
  if (!smoothedLandmarks || smoothedLandmarks.length !== raw.length) {
    smoothedLandmarks = raw.map(l => ({ ...l }));
    return smoothedLandmarks;
  }
  for (let i = 0; i < raw.length; i++) {
    const s = smoothedLandmarks[i];
    const r = raw[i];
    s.x = s.x + (r.x - s.x) * SMOOTH_FACTOR;
    s.y = s.y + (r.y - s.y) * SMOOTH_FACTOR;
    s.z = (s.z || 0) + ((r.z || 0) - (s.z || 0)) * SMOOTH_FACTOR;
    s.visibility = r.visibility;
  }
  return smoothedLandmarks;
}

// Angle definitions for 2D overlay: [pointA, vertex, pointB, label]
const ANGLE_OVERLAY_DEFS = [
  [23, 25, 27, '左膝'],
  [24, 26, 28, '右膝'],
  [11, 13, 15, '左肘'],
  [12, 14, 16, '右肘'],
  [13, 11, 23, '左肩'],
  [14, 12, 24, '右肩'],
  [11, 23, 25, '左髋'],
  [12, 24, 26, '右髋'],
];

// ═══════════════════════════════════
// Charts Setup
// ═══════════════════════════════════
const chartOptions = {
  responsive: true,
  maintainAspectRatio: false,
  animation: false,
  plugins: { legend: { display: false } },
  scales: {
    x: { display: false },
    y: { ticks: { font: { size: 9, family: 'JetBrains Mono' }, color: '#445060' }, grid: { color: 'rgba(0,200,180,0.06)' } },
  },
  elements: { point: { radius: 0 }, line: { borderWidth: 1.5 } },
};

const chartAngle = new Chart(document.getElementById('chartAngle'), {
  type: 'line',
  data: { labels: [], datasets: [{ data: [], borderColor: '#00ddaa', backgroundColor: 'rgba(0,220,170,0.08)', fill: true }] },
  options: { ...chartOptions },
});

const chartVelocity = new Chart(document.getElementById('chartVelocity'), {
  type: 'line',
  data: { labels: [], datasets: [{ data: [], borderColor: '#4488ff', backgroundColor: 'rgba(68,136,255,0.08)', fill: true }] },
  options: { ...chartOptions },
});

const chartDisplacement = new Chart(document.getElementById('chartDisplacement'), {
  type: 'line',
  data: { labels: [], datasets: [{ data: [], borderColor: '#ffaa00', backgroundColor: 'rgba(255,170,0,0.08)', fill: true }] },
  options: { ...chartOptions },
});

const chartTrajectory = new Chart(document.getElementById('chartTrajectory'), {
  type: 'line',
  data: {
    labels: [],
    datasets: [
      { label: 'X', data: [], borderColor: '#ff5566', borderWidth: 1.2 },
      { label: 'Y', data: [], borderColor: '#55ff88', borderWidth: 1.2 },
      { label: 'Z', data: [], borderColor: '#5588ff', borderWidth: 1.2 },
    ],
  },
  options: {
    ...chartOptions,
    plugins: {
      legend: { display: true, labels: { font: { size: 9 }, color: '#7a8ea0', boxWidth: 10, padding: 6 } },
    },
  },
});

// ═══════════════════════════════════
// MediaPipe Init
// ═══════════════════════════════════
async function initPoseTracker() {
  showStatus('初始化 MediaPipe...', false);
  const vision = await import('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@latest/vision_bundle.mjs');
  const { PoseLandmarker, FilesetResolver } = vision;

  const fileset = await FilesetResolver.forVisionTasks(
    'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@latest/wasm'
  );

  poseLandmarker = await PoseLandmarker.createFromOptions(fileset, {
    baseOptions: {
      modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/1/pose_landmarker_full.task',
      delegate: 'GPU',
    },
    runningMode: 'VIDEO',
    numPoses: 1,
  });

  showStatus('模型加载完成', false);
}

// ═══════════════════════════════════
// Webcam
// ═══════════════════════════════════
async function startWebcam() {
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { width: 640, height: 480, facingMode: 'user' },
    });
    videoEl.srcObject = stream;
    await videoEl.play();
    document.getElementById('videoOverlay').classList.add('hidden');
    return true;
  } catch (err) {
    showToast(`摄像头错误: ${err.message}`, 'error');
    return false;
  }
}

function stopWebcam() {
  if (stream) {
    stream.getTracks().forEach(t => t.stop());
    stream = null;
  }
  videoEl.srcObject = null;
}

// ═══════════════════════════════════
// Tracking Loop
// ═══════════════════════════════════
let lastPoseTime = -1;
function trackLoop() {
  if (!isTracking || !poseLandmarker) return;
  requestAnimationFrame(trackLoop);

  if (videoEl.readyState < 2) return;
  const now = performance.now();
  if (now === lastPoseTime) return;
  lastPoseTime = now;

  const startMs = performance.now();
  const results = poseLandmarker.detectForVideo(videoEl, now);
  const latency = Math.round(performance.now() - startMs);

  document.getElementById('statLatency').textContent = latency;

  if (results.landmarks && results.landmarks.length > 0) {
    const rawLm = results.landmarks[0];
    const lm = smoothLandmarks(rawLm);
    const wlm = results.worldLandmarks?.[0] || lm;
    frameCount++;

    // Draw 2D overlay
    draw2DPose(lm);

    // Update 3D skeleton
    skeleton.updatePose(lm);

    // Motion analysis
    analyzer.addFrame(lm, now);
    updateAnalytics(lm);

    // Confidence
    const avgVis = lm.reduce((sum, l) => sum + (l.visibility || 0), 0) / lm.length;
    document.getElementById('statConfidence').textContent = Math.round(avgVis * 100);
  }
}

// ═══════════════════════════════════
// 2D Drawing
// ═══════════════════════════════════
const CONNECTIONS_2D = [
  [11,12],[11,13],[13,15],[12,14],[14,16],
  [11,23],[12,24],[23,24],[23,25],[25,27],[24,26],[26,28],
];

function draw2DPose(landmarks) {
  canvas2D.width = videoEl.videoWidth || 640;
  canvas2D.height = videoEl.videoHeight || 480;
  ctx2D.clearRect(0, 0, canvas2D.width, canvas2D.height);

  const w = canvas2D.width;
  const h = canvas2D.height;

  // Draw connections with gradient
  ctx2D.lineWidth = 3;
  for (const [a, b] of CONNECTIONS_2D) {
    if (!landmarks[a] || !landmarks[b]) continue;
    if ((landmarks[a].visibility || 0) < 0.3 || (landmarks[b].visibility || 0) < 0.3) continue;
    const nameA = JOINT_NAMES[a] || '';
    const isLeft = nameA.startsWith('left');
    ctx2D.strokeStyle = isLeft ? 'rgba(0, 220, 170, 0.7)' : nameA.startsWith('right') ? 'rgba(68, 136, 255, 0.7)' : 'rgba(255, 170, 0, 0.6)';
    ctx2D.beginPath();
    ctx2D.moveTo(landmarks[a].x * w, landmarks[a].y * h);
    ctx2D.lineTo(landmarks[b].x * w, landmarks[b].y * h);
    ctx2D.stroke();
  }

  // Draw joints
  for (let i = 0; i < landmarks.length; i++) {
    const lm = landmarks[i];
    if ((lm.visibility || 0) < 0.3) continue;
    // Skip face landmarks (0-10) for cleaner look
    if (i <= 10) continue;
    const name = JOINT_NAMES[i] || '';
    const isLeft = name.startsWith('left');
    const color = isLeft ? '#00ddaa' : name.startsWith('right') ? '#4488ff' : '#ffaa00';

    // Outer glow
    ctx2D.fillStyle = isLeft ? 'rgba(0,220,170,0.12)' : 'rgba(68,136,255,0.12)';
    ctx2D.beginPath();
    ctx2D.arc(lm.x * w, lm.y * h, 10, 0, Math.PI * 2);
    ctx2D.fill();

    // Joint dot
    ctx2D.fillStyle = color;
    ctx2D.beginPath();
    ctx2D.arc(lm.x * w, lm.y * h, 5, 0, Math.PI * 2);
    ctx2D.fill();

    // Bright center
    ctx2D.fillStyle = '#fff';
    ctx2D.beginPath();
    ctx2D.arc(lm.x * w, lm.y * h, 2, 0, Math.PI * 2);
    ctx2D.fill();
  }

  // Draw angle arcs and labels at key joints
  drawAngleOverlays(landmarks, w, h);
}

function drawAngleOverlays(landmarks, w, h) {
  for (const [iA, iV, iB, label] of ANGLE_OVERLAY_DEFS) {
    const a = landmarks[iA];
    const v = landmarks[iV]; // vertex
    const b = landmarks[iB];
    if (!a || !v || !b) continue;
    if ((a.visibility || 0) < 0.4 || (v.visibility || 0) < 0.4 || (b.visibility || 0) < 0.4) continue;

    const vx = v.x * w, vy = v.y * h;
    const ax = a.x * w, ay = a.y * h;
    const bx = b.x * w, by = b.y * h;

    // Calculate angle
    const angleA = Math.atan2(ay - vy, ax - vx);
    const angleB = Math.atan2(by - vy, bx - vx);

    // Actual joint angle in degrees
    const dx1 = ax - vx, dy1 = ay - vy;
    const dx2 = bx - vx, dy2 = by - vy;
    const dot = dx1 * dx2 + dy1 * dy2;
    const cross = Math.sqrt((dx1*dx1+dy1*dy1) * (dx2*dx2+dy2*dy2));
    const angleDeg = cross > 0 ? Math.round(Math.acos(Math.max(-1, Math.min(1, dot / cross))) * 180 / Math.PI) : 0;

    // Draw arc
    const arcRadius = 18;
    // Determine start/end angles for the arc (shorter sweep)
    let startA = angleA;
    let endA = angleB;
    // Ensure we draw the shorter arc
    let diff = endA - startA;
    if (diff > Math.PI) startA += 2 * Math.PI;
    if (diff < -Math.PI) endA += 2 * Math.PI;

    const isLeft = label.includes('左');
    const arcColor = isLeft ? 'rgba(0, 220, 170, 0.5)' : 'rgba(68, 136, 255, 0.5)';
    const textColor = isLeft ? '#00ffcc' : '#66aaff';

    // Fill arc wedge
    ctx2D.fillStyle = isLeft ? 'rgba(0, 220, 170, 0.1)' : 'rgba(68, 136, 255, 0.1)';
    ctx2D.beginPath();
    ctx2D.moveTo(vx, vy);
    ctx2D.arc(vx, vy, arcRadius, startA, endA, startA > endA);
    ctx2D.closePath();
    ctx2D.fill();

    // Arc line
    ctx2D.strokeStyle = arcColor;
    ctx2D.lineWidth = 1.5;
    ctx2D.beginPath();
    ctx2D.arc(vx, vy, arcRadius, startA, endA, startA > endA);
    ctx2D.stroke();

    // Angle text
    const midAngle = (startA + endA) / 2;
    const textR = arcRadius + 14;
    const tx = vx + Math.cos(midAngle) * textR;
    const ty = vy + Math.sin(midAngle) * textR;

    ctx2D.font = 'bold 11px JetBrains Mono, monospace';
    ctx2D.fillStyle = textColor;
    ctx2D.textAlign = 'center';
    ctx2D.textBaseline = 'middle';

    // Background pill
    const text = `${angleDeg}°`;
    const textW = ctx2D.measureText(text).width + 8;
    ctx2D.fillStyle = 'rgba(0,0,0,0.6)';
    ctx2D.beginPath();
    ctx2D.roundRect(tx - textW/2, ty - 8, textW, 16, 4);
    ctx2D.fill();

    ctx2D.fillStyle = textColor;
    ctx2D.fillText(text, tx, ty);
  }
}

// ═══════════════════════════════════
// Analytics Update
// ═══════════════════════════════════
let chartUpdateCounter = 0;
function updateAnalytics(landmarks) {
  const angle = analyzer.getAngle(selectedJoint, landmarks);
  const velocity = analyzer.getAngularVelocity(selectedJoint);
  const def = { leftKnee: 25, rightKnee: 26, leftElbow: 13, rightElbow: 14, leftShoulder: 11, rightShoulder: 12, leftHip: 23, rightHip: 24 };
  const lmIdx = def[selectedJoint] || 25;
  const disp = analyzer.getDisplacement(lmIdx, 15);

  document.getElementById('metricAngle').textContent = angle !== null ? `${angle.toFixed(1)}°` : '--°';
  document.getElementById('metricVelocity').textContent = velocity.toFixed(0);
  document.getElementById('metricDisplacement').textContent = disp.toFixed(4);

  // Body stats
  const com = analyzer.getCenterOfMass(landmarks);
  const sw = analyzer.getShoulderWidth(landmarks);
  document.getElementById('statCOM').textContent = com !== null ? com.toFixed(3) : '--';
  document.getElementById('statShoulderW').textContent = sw !== null ? sw.toFixed(3) : '--';
  document.getElementById('statFps').textContent = `${Math.round(1000 / (performance.now() - (analyzer.history[analyzer.history.length - 2]?.timestamp || performance.now())))}`;

  // Update charts every 3 frames for performance
  chartUpdateCounter++;
  if (chartUpdateCounter % 3 !== 0) return;

  const angleHist = analyzer.getAngleHistory(selectedJoint, 60);
  const labels = angleHist.map((_, i) => i);

  chartAngle.data.labels = labels;
  chartAngle.data.datasets[0].data = angleHist;
  chartAngle.update('none');

  // Velocity chart (computed from angle differences)
  const velHist = angleHist.map((a, i) => i > 0 ? Math.abs(a - angleHist[i - 1]) * 30 : 0);
  chartVelocity.data.labels = labels;
  chartVelocity.data.datasets[0].data = velHist;
  chartVelocity.update('none');

  // Displacement
  const dispHist = labels.map(() => analyzer.getDisplacement(lmIdx, 5));
  chartDisplacement.data.labels = labels;
  chartDisplacement.data.datasets[0].data = dispHist;
  chartDisplacement.update('none');

  // Trajectory
  const traj = analyzer.getTrajectoryHistory(lmIdx, 60);
  chartTrajectory.data.labels = labels;
  chartTrajectory.data.datasets[0].data = traj.x;
  chartTrajectory.data.datasets[1].data = traj.y;
  chartTrajectory.data.datasets[2].data = traj.z;
  chartTrajectory.update('none');
}

// ═══════════════════════════════════
// UI Events
// ═══════════════════════════════════

// Start Tracking
document.getElementById('btnStartTracking').addEventListener('click', async () => {
  if (isTracking) return;
  const btn = document.getElementById('btnStartTracking');
  btn.disabled = true;
  btn.innerHTML = '<span class="btn-icon">⏳</span> 加载中...';

  if (!poseLandmarker) await initPoseTracker();
  const ok = await startWebcam();
  if (!ok) { btn.disabled = false; btn.innerHTML = '<span class="btn-icon">▶</span> 开始追踪'; return; }

  isTracking = true;
  showStatus('追踪中', true);
  btn.innerHTML = '<span class="btn-icon">✓</span> 追踪中';
  btn.classList.remove('btn-glow');
  document.getElementById('btnRecord').disabled = false;
  document.getElementById('btnStop').disabled = false;

  trackLoop();
});

// Stop
document.getElementById('btnStop').addEventListener('click', () => {
  isTracking = false;
  isRecording = false;
  stopWebcam();
  showStatus('已停止', false);

  const btn = document.getElementById('btnStartTracking');
  btn.disabled = false;
  btn.innerHTML = '<span class="btn-icon">▶</span> 开始追踪';
  btn.classList.add('btn-glow');
  document.getElementById('btnRecord').disabled = true;
  document.getElementById('btnStop').disabled = true;
  document.getElementById('btnRecord').innerHTML = '<span class="btn-icon">⏺</span> 录制';
  document.getElementById('videoOverlay').classList.remove('hidden');

  const si = document.getElementById('statusIndicator');
  si.classList.remove('active', 'recording');
});

// Record
document.getElementById('btnRecord').addEventListener('click', () => {
  if (!isTracking) return;
  isRecording = !isRecording;
  const btn = document.getElementById('btnRecord');
  const si = document.getElementById('statusIndicator');

  if (isRecording) {
    analyzer.clear();
    btn.innerHTML = '<span class="btn-icon">⏹</span> 停止录制';
    si.classList.add('recording');
    si.querySelector('.status-text').textContent = '录制中';
    showToast('🔴 开始录制');
  } else {
    btn.innerHTML = '<span class="btn-icon">⏺</span> 录制';
    si.classList.remove('recording');
    si.querySelector('.status-text').textContent = '追踪中';
    showToast(`✅ 录制完成: ${analyzer.history.length} 帧`);
  }
});

// Load Video
document.getElementById('btnLoadVideo').addEventListener('click', () => {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'video/*';
  input.onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const url = URL.createObjectURL(file);
    videoEl.srcObject = null;
    videoEl.src = url;
    videoEl.loop = true;
    await videoEl.play();
    document.getElementById('videoOverlay').classList.add('hidden');

    if (!poseLandmarker) await initPoseTracker();
    isTracking = true;
    showStatus('视频追踪中', true);
    document.getElementById('btnRecord').disabled = false;
    document.getElementById('btnStop').disabled = false;
    trackLoop();
  };
  input.click();
});

// Joint selector
document.getElementById('selectJoint').addEventListener('change', (e) => {
  selectedJoint = e.target.value;
});

// Tracking options
document.querySelectorAll('.chip-toggle').forEach(chip => {
  chip.addEventListener('click', () => {
    chip.classList.toggle('active');
  });
});

// 3D View buttons
document.querySelectorAll('.view-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.view-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    skeleton.setView(btn.dataset.view);
  });
});

document.getElementById('btnToggleTrail')?.addEventListener('click', () => {
  skeleton.toggleTrail();
  showToast(skeleton.showTrail ? '轨迹已开启' : '轨迹已关闭');
});
document.getElementById('btnToggleGrid')?.addEventListener('click', () => skeleton.toggleGrid());
document.getElementById('btnResetView')?.addEventListener('click', () => skeleton.resetView());

// Mode tabs
document.querySelectorAll('.mode-tab').forEach(tab => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.mode-tab').forEach(t => t.classList.remove('active'));
    tab.classList.add('active');
    // Timeline visibility
    const tl = document.getElementById('timeline');
    if (tab.dataset.mode === 'replay') tl.classList.remove('hidden');
    else tl.classList.add('hidden');
  });
});

// Export
document.getElementById('btnExport')?.addEventListener('click', () => {
  document.getElementById('exportModal').style.display = '';
});
document.getElementById('btnCloseExport')?.addEventListener('click', () => {
  document.getElementById('exportModal').style.display = 'none';
});
document.querySelectorAll('.export-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const format = btn.dataset.format;
    if (format === 'csv') {
      downloadFile('freemocap_data.csv', analyzer.exportCSV(), 'text/csv');
    } else if (format === 'json') {
      downloadFile('freemocap_data.json', analyzer.exportJSON(), 'application/json');
    } else if (format === 'screenshot') {
      const link = document.createElement('a');
      link.download = 'freemocap_screenshot.png';
      link.href = document.getElementById('canvas3D').toDataURL();
      link.click();
    }
    document.getElementById('exportModal').style.display = 'none';
    showToast(`${format.toUpperCase()} 导出完成 ✓`);
  });
});

// Settings
document.getElementById('btnSettings')?.addEventListener('click', () => { document.getElementById('settingsModal').style.display = ''; });
document.getElementById('btnCloseSettings')?.addEventListener('click', () => { document.getElementById('settingsModal').style.display = 'none'; });
document.getElementById('settingsModal')?.addEventListener('click', (e) => { if (e.target.id === 'settingsModal') e.target.style.display = 'none'; });

document.getElementById('settingSmooth')?.addEventListener('input', (e) => {
  document.getElementById('smoothVal').textContent = (parseInt(e.target.value) / 100).toFixed(1);
});
document.getElementById('settingConfidence')?.addEventListener('input', (e) => {
  document.getElementById('confVal').textContent = (parseInt(e.target.value) / 100).toFixed(1);
});
document.getElementById('settingTrailLen')?.addEventListener('change', (e) => {
  skeleton.trailLength = parseInt(e.target.value) || 30;
});

// ═══════════════════════════════════
// Utilities
// ═══════════════════════════════════
function showStatus(text, active) {
  const si = document.getElementById('statusIndicator');
  si.querySelector('.status-text').textContent = text;
  si.classList.toggle('active', active);
}

function showToast(message, type = 'info') {
  const existing = document.querySelector('.toast');
  if (existing) existing.remove();
  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.style.cssText = `
    position:fixed;bottom:60px;left:50%;transform:translateX(-50%);
    padding:8px 20px;border-radius:8px;font-size:12px;font-weight:500;
    z-index:300;pointer-events:none;backdrop-filter:blur(12px);
    animation:toastIn 0.3s ease-out;
    ${type === 'error' ? 'background:rgba(200,40,40,0.85);color:#fff;border:1px solid rgba(255,80,80,0.5);' : 'background:rgba(12,12,28,0.9);color:#e0eaf0;border:1px solid rgba(0,200,180,0.3);'}
  `;
  toast.textContent = message;
  document.body.appendChild(toast);
  setTimeout(() => { toast.style.opacity = '0'; toast.style.transition = 'opacity 0.3s'; setTimeout(() => toast.remove(), 300); }, 2500);
}

function downloadFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

console.log('%c💀 FreeMoCap Studio v1.8', 'color: #00ddaa; font-size: 16px; font-weight: bold;');
console.log('%c  实时动作捕捉分析 — Ready', 'color: #7a8ea0; font-size: 12px;');
