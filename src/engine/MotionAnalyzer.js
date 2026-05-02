import * as THREE from 'three';

/**
 * Computes biomechanical metrics from pose landmarks:
 * - Joint angles
 * - Angular velocity
 * - Displacement / position tracking
 * - Center of mass estimation
 */

// Joint angle definitions: [point A, vertex, point B]
const ANGLE_DEFS = {
  leftKnee:      [23, 25, 27],
  rightKnee:     [24, 26, 28],
  leftElbow:     [11, 13, 15],
  rightElbow:    [12, 14, 16],
  leftShoulder:  [13, 11, 23],
  rightShoulder: [14, 12, 24],
  leftHip:       [11, 23, 25],
  rightHip:      [12, 24, 26],
};

export class MotionAnalyzer {
  constructor() {
    this.history = [];       // Array of { timestamp, landmarks }
    this.maxHistory = 300;   // ~10 seconds at 30fps
    this.prevAngles = {};
    this.prevTimestamp = 0;
  }

  /** Add a frame of landmarks */
  addFrame(landmarks, timestamp) {
    if (!landmarks || landmarks.length < 33) return;
    this.history.push({ timestamp, landmarks: landmarks.map(l => ({ ...l })) });
    if (this.history.length > this.maxHistory) this.history.shift();
  }

  /** Calculate angle at vertex B given points A-B-C */
  static calcAngle(a, b, c) {
    const ba = new THREE.Vector3(a.x - b.x, a.y - b.y, (a.z || 0) - (b.z || 0));
    const bc = new THREE.Vector3(c.x - b.x, c.y - b.y, (c.z || 0) - (b.z || 0));
    const dot = ba.dot(bc);
    const cross = ba.length() * bc.length();
    if (cross === 0) return 0;
    const cosAngle = Math.max(-1, Math.min(1, dot / cross));
    return (Math.acos(cosAngle) * 180) / Math.PI;
  }

  /** Get current angle for a named joint */
  getAngle(jointName, landmarks) {
    const def = ANGLE_DEFS[jointName];
    if (!def || !landmarks) return null;
    const [iA, iB, iC] = def;
    if (!landmarks[iA] || !landmarks[iB] || !landmarks[iC]) return null;
    return MotionAnalyzer.calcAngle(landmarks[iA], landmarks[iB], landmarks[iC]);
  }

  /** Get angular velocity (deg/s) for a joint */
  getAngularVelocity(jointName) {
    if (this.history.length < 2) return 0;
    const curr = this.history[this.history.length - 1];
    const prev = this.history[this.history.length - 2];
    const dt = (curr.timestamp - prev.timestamp) / 1000;
    if (dt <= 0) return 0;

    const angleCurr = this.getAngle(jointName, curr.landmarks);
    const anglePrev = this.getAngle(jointName, prev.landmarks);
    if (angleCurr === null || anglePrev === null) return 0;

    return Math.abs(angleCurr - anglePrev) / dt;
  }

  /** Get displacement of a specific landmark over the last N frames */
  getDisplacement(landmarkIdx, nFrames = 10) {
    if (this.history.length < nFrames) return 0;
    const start = this.history[this.history.length - nFrames].landmarks[landmarkIdx];
    const end = this.history[this.history.length - 1].landmarks[landmarkIdx];
    if (!start || !end) return 0;
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const dz = (end.z || 0) - (start.z || 0);
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }

  /** Estimate center of mass height (simplified: average of hip Y values) */
  getCenterOfMass(landmarks) {
    if (!landmarks || !landmarks[23] || !landmarks[24]) return null;
    return (landmarks[23].y + landmarks[24].y) / 2;
  }

  /** Shoulder width (normalized) */
  getShoulderWidth(landmarks) {
    if (!landmarks || !landmarks[11] || !landmarks[12]) return null;
    const dx = landmarks[12].x - landmarks[11].x;
    const dy = landmarks[12].y - landmarks[11].y;
    return Math.sqrt(dx * dx + dy * dy);
  }

  /** Get angle history for charting (last N frames) */
  getAngleHistory(jointName, nFrames = 60) {
    const frames = this.history.slice(-nFrames);
    return frames.map(f => this.getAngle(jointName, f.landmarks) || 0);
  }

  /** Get trajectory history for a landmark (X, Y, Z arrays) */
  getTrajectoryHistory(landmarkIdx, nFrames = 60) {
    const frames = this.history.slice(-nFrames);
    return {
      x: frames.map(f => f.landmarks[landmarkIdx]?.x || 0),
      y: frames.map(f => f.landmarks[landmarkIdx]?.y || 0),
      z: frames.map(f => (f.landmarks[landmarkIdx]?.z || 0)),
    };
  }

  /** Get all current angles */
  getAllAngles(landmarks) {
    const result = {};
    for (const name of Object.keys(ANGLE_DEFS)) {
      result[name] = this.getAngle(name, landmarks);
    }
    return result;
  }

  /** Export recorded data as CSV */
  exportCSV() {
    if (this.history.length === 0) return '';
    const headers = ['frame', 'timestamp'];
    for (let i = 0; i < 33; i++) {
      const name = `landmark_${i}`;
      headers.push(`${name}_x`, `${name}_y`, `${name}_z`, `${name}_visibility`);
    }

    const rows = this.history.map((frame, idx) => {
      const row = [idx, frame.timestamp.toFixed(2)];
      for (let i = 0; i < 33; i++) {
        const lm = frame.landmarks[i] || {};
        row.push(
          (lm.x || 0).toFixed(6),
          (lm.y || 0).toFixed(6),
          (lm.z || 0).toFixed(6),
          (lm.visibility || 0).toFixed(4),
        );
      }
      return row.join(',');
    });

    return headers.join(',') + '\n' + rows.join('\n');
  }

  /** Export as JSON */
  exportJSON() {
    return JSON.stringify({
      frameCount: this.history.length,
      exportedAt: new Date().toISOString(),
      frames: this.history,
    }, null, 2);
  }

  clear() {
    this.history = [];
  }
}

export { ANGLE_DEFS };
