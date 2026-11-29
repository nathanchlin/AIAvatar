/**
 * Three.js + @pixiv/three-vrm 高自然度 60fps 语音驱动 3D 虚拟人像引擎 (v6 · 单人 + 多角色 3D 群聊舞台)
 *
 * 核心能力：
 * 1. 底层细分面部微表情驱动（VRoid Fcl_BRW_* 眉毛 / Fcl_EYE_* 笑眼微睁 / Fcl_MTH_Up 嘴角微笑 独立解耦控制）
 * 2. 毫秒级中文拼音口型时间轴（b/p/m 真实双唇闭合、复韵母平滑过渡 + 实时音频能量门控）
 * 3. 词级动作编排时间轴 + 二阶临界阻尼弹簧骨骼动力学 + 五指渐进自然弯曲
 * 4. 多角色 3D 同台群聊舞台（AvatarActor 独立实例）：
 *    - 同屏 2~4 位 3D VRM 角色半圆弧自然站位，独立呼吸相位与眨眼节奏
 *    - 全员同步倾听用户，各自触发不同表情与手势反应
 *    - 某位角色发言时，其余角色自动转头注视发言者、点头或做微表情，发言者也会在对话对象与用户镜头间自然切换目光
 *    - 实时 3D→2D 屏幕坐标投影，驱动角色头顶/胸前悬浮名牌与内心反应气泡
 */
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { FBXLoader } from "three/addons/loaders/FBXLoader.js";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { VRMLoaderPlugin, VRMUtils } from "@pixiv/three-vrm";
import {
  VRMAnimationLoaderPlugin,
  createVRMAnimationHumanoidTracks,
} from "@pixiv/three-vrm-animation";

/** Mixamo 标准骨骼名 -> VRM Humanoid 标准骨骼名映射表（支持直接导入 Mixamo .fbx 动捕动作） */
const MIXAMO_VRM_RIG_MAP = {
  mixamorigHips: "hips",
  mixamorigSpine: "spine",
  mixamorigSpine1: "chest",
  mixamorigSpine2: "upperChest",
  mixamorigNeck: "neck",
  mixamorigHead: "head",
  mixamorigLeftShoulder: "leftShoulder",
  mixamorigLeftArm: "leftUpperArm",
  mixamorigLeftForeArm: "leftLowerArm",
  mixamorigLeftHand: "leftHand",
  mixamorigLeftHandThumb1: "leftThumbMetacarpal",
  mixamorigLeftHandThumb2: "leftThumbProximal",
  mixamorigLeftHandThumb3: "leftThumbDistal",
  mixamorigLeftHandIndex1: "leftIndexProximal",
  mixamorigLeftHandIndex2: "leftIndexIntermediate",
  mixamorigLeftHandIndex3: "leftIndexDistal",
  mixamorigLeftHandMiddle1: "leftMiddleProximal",
  mixamorigLeftHandMiddle2: "leftMiddleIntermediate",
  mixamorigLeftHandMiddle3: "leftMiddleDistal",
  mixamorigLeftHandRing1: "leftRingProximal",
  mixamorigLeftHandRing2: "leftRingIntermediate",
  mixamorigLeftHandRing3: "leftRingDistal",
  mixamorigLeftHandPinky1: "leftLittleProximal",
  mixamorigLeftHandPinky2: "leftLittleIntermediate",
  mixamorigLeftHandPinky3: "leftLittleDistal",
  mixamorigRightShoulder: "rightShoulder",
  mixamorigRightArm: "rightUpperArm",
  mixamorigRightForeArm: "rightLowerArm",
  mixamorigRightHand: "rightHand",
  mixamorigRightHandThumb1: "rightThumbMetacarpal",
  mixamorigRightHandThumb2: "rightThumbProximal",
  mixamorigRightHandThumb3: "rightThumbDistal",
  mixamorigRightHandIndex1: "rightIndexProximal",
  mixamorigRightHandIndex2: "rightIndexIntermediate",
  mixamorigRightHandIndex3: "rightIndexDistal",
  mixamorigRightHandMiddle1: "rightMiddleProximal",
  mixamorigRightHandMiddle2: "rightMiddleIntermediate",
  mixamorigRightHandMiddle3: "rightMiddleDistal",
  mixamorigRightHandRing1: "rightRingProximal",
  mixamorigRightHandRing2: "rightRingIntermediate",
  mixamorigRightHandRing3: "rightRingDistal",
  mixamorigRightHandPinky1: "rightLittleProximal",
  mixamorigRightHandPinky2: "rightLittleIntermediate",
  mixamorigRightHandPinky3: "rightLittleDistal",
  mixamorigLeftUpLeg: "leftUpperLeg",
  mixamorigLeftLeg: "leftLowerLeg",
  mixamorigLeftFoot: "leftFoot",
  mixamorigLeftToeBase: "leftToes",
  mixamorigRightUpLeg: "rightUpperLeg",
  mixamorigRightLeg: "rightLowerLeg",
  mixamorigRightFoot: "rightFoot",
  mixamorigRightToeBase: "rightToes",
};

const FULLBODY_BONE_NAMES = [
  "hips", "spine", "chest", "upperChest", "neck", "head",
  "leftShoulder", "leftUpperArm", "leftLowerArm", "leftHand",
  "rightShoulder", "rightUpperArm", "rightLowerArm", "rightHand",
  "leftUpperLeg", "leftLowerLeg", "leftFoot", "leftToes",
  "rightUpperLeg", "rightLowerLeg", "rightFoot", "rightToes",
  "leftThumbMetacarpal", "leftThumbProximal", "leftThumbDistal",
  "leftIndexProximal", "leftIndexIntermediate", "leftIndexDistal",
  "leftMiddleProximal", "leftMiddleIntermediate", "leftMiddleDistal",
  "leftRingProximal", "leftRingIntermediate", "leftRingDistal",
  "leftLittleProximal", "leftLittleIntermediate", "leftLittleDistal",
  "rightThumbMetacarpal", "rightThumbProximal", "rightThumbDistal",
  "rightIndexProximal", "rightIndexIntermediate", "rightIndexDistal",
  "rightMiddleProximal", "rightMiddleIntermediate", "rightMiddleDistal",
  "rightRingProximal", "rightRingIntermediate", "rightRingDistal",
  "rightLittleProximal", "rightLittleIntermediate", "rightLittleDistal",
];

const UPPER_GESTURE_BONES = new Set([
  "leftShoulder", "leftUpperArm", "leftLowerArm", "leftHand",
  "rightShoulder", "rightUpperArm", "rightLowerArm", "rightHand",
]);

/** 将 Mixamo FBX 动画重定向为标准 VRM AnimationClip（兼容 VRM 0.x 与 1.0） */
function createMixamoAnimationClip(fbxAsset, vrm) {
  const clip = THREE.AnimationClip.findByName(fbxAsset.animations, "mixamo.com") || fbxAsset.animations?.[0];
  if (!clip) throw new Error("FBX 文件中未找到有效骨骼动画轨道");

  fbxAsset.updateMatrixWorld(true);
  const tracks = [];
  const restRotationInverse = new THREE.Quaternion();
  const parentRestWorldRotation = new THREE.Quaternion();
  const _quatA = new THREE.Quaternion();
  const _vec3 = new THREE.Vector3();

  const findMixamoVrmBone = (rawName) => {
    const clean = rawName.replace(/^.*:/, "").replace(/[^a-zA-Z0-9_]/g, "");
    if (MIXAMO_VRM_RIG_MAP[clean]) return MIXAMO_VRM_RIG_MAP[clean];
    const prefixed = clean.startsWith("mixamorig") ? clean : `mixamorig${clean}`;
    return MIXAMO_VRM_RIG_MAP[prefixed] || null;
  };

  let motionHipsHeight = 1.0;
  const hipsNode = fbxAsset.getObjectByName("mixamorigHips") || fbxAsset.getObjectByName("Hips");
  if (hipsNode) {
    motionHipsHeight = Math.abs(hipsNode.position.y) || 1.0;
  }
  const vrmHipsHeight = vrm.humanoid?.normalizedRestPose?.hips?.position?.[1] || 0.90;
  const hipsPositionScale = vrmHipsHeight / Math.max(0.01, motionHipsHeight);
  const isVrm0 = vrm?.meta?.metaVersion === "0";

  clip.tracks.forEach((track) => {
    const dotIdx = track.name.lastIndexOf(".");
    if (dotIdx <= 0) return;
    const rawRigName = track.name.slice(0, dotIdx);
    const propertyName = track.name.slice(dotIdx + 1);
    const vrmBoneName = findMixamoVrmBone(rawRigName);
    const vrmNodeName = vrmBoneName ? vrm.humanoid?.getNormalizedBoneNode(vrmBoneName)?.name : null;
    const mixamoRigNode = fbxAsset.getObjectByName(rawRigName);
    if (!vrmNodeName || !mixamoRigNode) return;

    mixamoRigNode.getWorldQuaternion(restRotationInverse).invert();
    if (mixamoRigNode.parent) {
      mixamoRigNode.parent.getWorldQuaternion(parentRestWorldRotation);
    } else {
      parentRestWorldRotation.identity();
    }

    if (track instanceof THREE.QuaternionKeyframeTrack && propertyName === "quaternion") {
      const outValues = new Float32Array(track.values.length);
      for (let i = 0; i < track.values.length; i += 4) {
        _quatA.set(track.values[i], track.values[i + 1], track.values[i + 2], track.values[i + 3]);
        _quatA.premultiply(parentRestWorldRotation).multiply(restRotationInverse);
        outValues[i] = isVrm0 ? -_quatA.x : _quatA.x;
        outValues[i + 1] = _quatA.y;
        outValues[i + 2] = isVrm0 ? -_quatA.z : _quatA.z;
        outValues[i + 3] = _quatA.w;
      }
      tracks.push(new THREE.QuaternionKeyframeTrack(`${vrmNodeName}.quaternion`, track.times, outValues));
    } else if (track instanceof THREE.VectorKeyframeTrack && propertyName === "position" && vrmBoneName === "hips") {
      const outValues = new Float32Array(track.values.length);
      for (let i = 0; i < track.values.length; i += 3) {
        const vx = track.values[i] * hipsPositionScale;
        const vy = track.values[i + 1] * hipsPositionScale;
        const vz = track.values[i + 2] * hipsPositionScale;
        outValues[i] = isVrm0 ? -vx : vx;
        outValues[i + 1] = vy;
        outValues[i + 2] = isVrm0 ? -vz : vz;
      }
      tracks.push(new THREE.VectorKeyframeTrack(`${vrmNodeName}.position`, track.times, outValues));
    }
  });

  return new THREE.AnimationClip(clip.name || "MixamoClip", clip.duration, tracks);
}

/** 为 VRM 创建纯骨骼（不覆盖口型/眨眼）的 VRMA AnimationClip */
function createVRMAHumanoidOnlyClip(vrmAnimation, vrm) {
  const tracks = [];
  const humanoidTracks = createVRMAnimationHumanoidTracks(
    vrmAnimation,
    vrm.humanoid,
    vrm?.meta?.metaVersion === "0" ? "0" : "1"
  );
  tracks.push(...humanoidTracks.translation.values());
  tracks.push(...humanoidTracks.rotation.values());
  return new THREE.AnimationClip("VRMAClip", vrmAnimation.duration || 1.0, tracks);
}

function shortestAngleDiff(from, to) {
  let d = (to - from) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
}

/** 二阶临界阻尼弹簧（消除机械线性插值折角，赋予真实惯性与柔和缓冲） */
class SpringEuler {
  constructor(omega = 8) {
    this.omega = omega;
    this.x = 0; this.y = 0; this.z = 0;
    this.vx = 0; this.vy = 0; this.vz = 0;
  }
  step(tx, ty, tz, dt, omegaOverride = null) {
    const w = omegaOverride || this.omega;
    const k = w * w;
    const d = 2 * w * 0.98;
    const ax = -k * (this.x - tx) - d * this.vx;
    const ay = -k * (this.y - ty) - d * this.vy;
    const az = -k * (this.z - tz) - d * this.vz;
    this.vx += ax * dt; this.vy += ay * dt; this.vz += az * dt;
    this.x += this.vx * dt; this.y += this.vy * dt; this.z += this.vz * dt;
  }
}

const FINGER_GROUPS = [
  { prefix: "Thumb",  ratio: 0.45 },
  { prefix: "Index",  ratio: 0.65 },
  { prefix: "Middle", ratio: 0.88 },
  { prefix: "Ring",   ratio: 1.08 },
  { prefix: "Little", ratio: 1.25 },
];

const EMOTION_MAP = {
  neutral:   { smile: 0.20, eyeSmile: 0.14, browUp: 0.08, browFurrow: 0, browSad: 0, eyeWide: 0, joyPulse: 0 },
  happy:     { smile: 0.72, eyeSmile: 0.62, browUp: 0.30, browFurrow: 0, browSad: 0, eyeWide: 0, joyPulse: 0.38 },
  relaxed:   { smile: 0.45, eyeSmile: 0.36, browUp: 0.18, browFurrow: 0, browSad: 0, eyeWide: 0, joyPulse: 0 },
  surprised: { smile: 0.16, eyeSmile: 0.0,  browUp: 0.82, browFurrow: 0, browSad: 0, eyeWide: 0.65, joyPulse: 0 },
  sad:       { smile: 0.0,  eyeSmile: 0.0,  browUp: 0.0,  browFurrow: 0, browSad: 0.62, eyeWide: 0, joyPulse: 0 },
  focused:   { smile: 0.10, eyeSmile: 0.05, browUp: 0.0,  browFurrow: 0.38, browSad: 0, eyeWide: 0.08, joyPulse: 0 },
};

/** 单个 3D 虚拟人像角色控制器（独立骨骼弹簧、微表情、口型、视线、呼吸相位） */
class AvatarActor {
  constructor(id, { name = "角色", role = "", color = "#60a5fa", sourceUrl = "" } = {}) {
    this.id = id;
    this.name = name;
    this.role = role;
    this.color = color;
    this.sourceUrl = sourceUrl;

    this.vrm = null;
    this.faceMeshes = [];
    this.hasFineMorphs = false;
    this.state = "idle"; // "idle" | "listening" | "thinking" | "speaking"

    // 错开每个角色的呼吸与微动相位，杜绝多人同频机械感
    this.phaseOffset = Math.random() * 25.0;
    this.idleAsymSign = Math.random() < 0.5 ? 1 : -1;
    this.basePos = new THREE.Vector3(0, 0, 0);
    this.baseRotY = 0;
    this.vrmFacingOffset = 0;

    // 脚下柔和聚光环（群聊模式下高亮当前发言者）
    this.ringMesh = null;
    this.ringGlow = 0;

    // 细分微表情平滑状态
    this.faceState = {
      smile: 0.22,
      eyeSmile: 0.16,
      eyeWide: 0.0,
      browUp: 0.08,
      browFurrow: 0.0,
      browSad: 0.0,
      joyPulse: 0.0,
    };
    this.manualFaceTarget = null;
    this.manualFaceTimer = 0;

    // 手势状态
    this.manualGesture = null;
    this.manualGestureTimer = 0;
    this.activeActionStart = 0;

    // 独立眨眼节律
    this.blinkTimer = 1.4 + Math.random() * 2.8;
    this.blinkPhase = 0;
    this.doubleBlinkQueued = false;

    // 独立视线与扫视
    this.saccadeTarget = { x: 0, y: 0 };
    this.saccadeCurrent = { x: 0, y: 0 };
    this.saccadeTimer = 1.2 + Math.random() * 1.4;
    this.lookAtObj = new THREE.Object3D();
    this.eyeWorldPos = new THREE.Vector3(0, 1.50, 0);
    this.headWorldPos = new THREE.Vector3(0, 1.48, 0);
    this.socialYaw = 0;
    this.socialPitch = 0;

    // 独立口型与语音重音
    this.visemes = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
    this.voiceEnergy = 0;
    this.prevVoiceEnergy = 0;
    this.pitchAccent = 0;

    // 关节二阶弹簧实例（柔和松弛阻尼，过渡自然不僵硬）
    this.springs = {
      hips: new SpringEuler(3.8),
      spine: new SpringEuler(4.6),
      chest: new SpringEuler(5.4),
      upperChest: new SpringEuler(6.0),
      neck: new SpringEuler(7.2),
      head: new SpringEuler(8.2),
      leftShoulder: new SpringEuler(6.2),
      rightShoulder: new SpringEuler(6.2),
      leftUpperArm: new SpringEuler(6.6),
      rightUpperArm: new SpringEuler(6.6),
      leftLowerArm: new SpringEuler(8.2),
      rightLowerArm: new SpringEuler(8.2),
      leftHand: new SpringEuler(10.0),
      rightHand: new SpringEuler(10.0),
      leftUpperLeg: new SpringEuler(4.0),
      rightUpperLeg: new SpringEuler(4.0),
    };
    this.fingerCurlL = 0.38;
    this.fingerCurlR = 0.35;
    this.indexExtendR = 0.0;

    // 全身动捕/VRMA/Mixamo 动作系统状态（使用独立镜像骨骼 _animRig 采样，彻底避免与程序化骨骼写入互相覆盖导致跳帧）
    this.mixer = null;
    this._animRig = null;
    this._animRigNodes = new Map();
    this.motionAction = null;
    this._motionClip = null;
    this._motionAnimatedBones = new Set();
    this._motionHasHipsPos = false;
    this._motionReqId = 0;
    this.motionMeta = null;
    this.motionBlend = 0;
    this.motionFadingOut = false;
    this.motionPlayTime = 0;
    this._poseSnapQuats = new Map();
    this._poseSnapHipsPos = new THREE.Vector3();
    this._hasPoseSnap = false;
    this._transElapsed = 0;
    this._transDuration = 0;
    this._fadeOutElapsed = 0;
    this._fadeOutDuration = 0;
    this._fadeOutStartBlend = 1.0;
    this.seatedUpperBlend = 0;
    this.isSeated = false;
    this.standPos = new THREE.Vector3(0, 0, 0);
    this.standRotY = 0;
    this.restHipsPos = new THREE.Vector3(0, 0.90, 0);
    this.locomotion = null;
    this._tmpQuat = new THREE.Quaternion();
  }

  attachVRM(vrm, scene, showRing = false) {
    this.dispose(scene);
    this.vrm = vrm;
    // VRM 0.x 原生朝向 -Z（背对镜头朝向沙发），需保留 +Math.PI 朝向补偿以正面面向用户（+Z）
    this.vrmFacingOffset = (vrm?.meta?.metaVersion === "0") ? Math.PI : 0;
    this.vrm.scene.userData.actorId = this.id;
    this.vrm.scene.traverse((obj) => {
      obj.frustumCulled = false;
      obj.userData.actorId = this.id;
    });
    this._discoverFineFaceMorphs(vrm.scene);

    // 记录归一化骨盆初始静息位置，确保全身动作结束后准确归位
    const restHipsArr = vrm.humanoid?.normalizedRestPose?.hips?.position;
    const hipsNode = this._getBone("hips");
    if (Array.isArray(restHipsArr) && restHipsArr.length === 3) {
      this.restHipsPos.set(restHipsArr[0], restHipsArr[1], restHipsArr[2]);
    } else if (hipsNode) {
      this.restHipsPos.copy(hipsNode.position);
    } else {
      this.restHipsPos.set(0, 0.90, 0);
    }
    // 为当前角色构建独立的镜像骨骼动画靶标，防止 AnimationMixer 的 PropertyMixer 脏检查
    // 与每帧程序化骨骼写入互相干扰而漏写静态/钳制帧导致动作跳变
    this._animRig = new THREE.Group();
    this._animRig.name = `AnimRig_${this.id}`;
    this._animRigNodes = new Map();
    for (const bn of FULLBODY_BONE_NAMES) {
      const realBone = this._getBone(bn);
      if (realBone && realBone.name) {
        const proxy = new THREE.Object3D();
        proxy.name = realBone.name;
        if (bn === "hips") proxy.position.copy(this.restHipsPos);
        this._animRig.add(proxy);
        this._animRigNodes.set(bn, proxy);
      }
    }
    this.mixer = new THREE.AnimationMixer(this._animRig);

    // 初始自然放松垂臂姿态（避免加载首帧僵硬弹跳）
    this.springs.leftShoulder.z = 0.07;
    this.springs.rightShoulder.z = -0.07;
    this.springs.leftUpperArm.x = 0.09;
    this.springs.leftUpperArm.z = 1.32;
    this.springs.rightUpperArm.x = 0.10;
    this.springs.rightUpperArm.z = -1.31;
    this.springs.leftLowerArm.y = -0.36;
    this.springs.leftLowerArm.z = 0.06;
    this.springs.rightLowerArm.y = 0.31;
    this.springs.rightLowerArm.z = -0.06;
    this.springs.leftHand.z = 0.10;
    this.springs.rightHand.z = -0.10;

    this.vrm.scene.position.copy(this.basePos);
    this.vrm.scene.rotation.y = this.vrmFacingOffset + this.baseRotY;
    scene.add(vrm.scene);
    scene.add(this.lookAtObj);
    if (vrm.lookAt) vrm.lookAt.target = this.lookAtObj;

    this.setRingVisible(showRing, scene);
  }

  setRingVisible(visible, scene) {
    if (visible && !this.ringMesh) {
      const geo = new THREE.RingGeometry(0.24, 0.34, 40);
      const mat = new THREE.MeshBasicMaterial({
        color: new THREE.Color(this.color || "#60a5fa"),
        transparent: true,
        opacity: 0.16,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      this.ringMesh = new THREE.Mesh(geo, mat);
      this.ringMesh.rotation.x = -Math.PI / 2;
      this.ringMesh.position.set(this.basePos.x, 0.015, this.basePos.z);
      scene.add(this.ringMesh);
    } else if (!visible && this.ringMesh) {
      scene.remove(this.ringMesh);
      this.ringMesh.geometry.dispose();
      this.ringMesh.material.dispose();
      this.ringMesh = null;
    } else if (visible && this.ringMesh) {
      this.ringMesh.material.color.set(this.color || "#60a5fa");
      this.ringMesh.position.set(this.basePos.x, 0.015, this.basePos.z);
    }
  }

  setPlacement(x, y, z, rotY, { updateStand = true } = {}) {
    this.basePos.set(x, y, z);
    this.baseRotY = rotY;
    if (updateStand) {
      this.standPos.set(x, y, z);
      this.standRotY = rotY;
    }
    if (this.vrm) {
      this.vrm.scene.position.copy(this.basePos);
      this.vrm.scene.rotation.y = (this.vrmFacingOffset || 0) + this.baseRotY;
    }
    if (this.ringMesh) {
      this.ringMesh.position.set(x, 0.015, z);
    }
  }

  dispose(scene) {
    this._motionReqId++;
    this._clearMixerAction();
    if (this.mixer) {
      if (this._animRig) this.mixer.uncacheRoot(this._animRig);
      else if (this.vrm) this.mixer.uncacheRoot(this.vrm.scene);
      this.mixer = null;
    }
    this._animRig = null;
    this._animRigNodes.clear();
    this.motionMeta = null;
    this.motionBlend = 0;
    this.motionFadingOut = false;
    this._hasPoseSnap = false;
    this._poseSnapQuats.clear();
    this.seatedUpperBlend = 0;
    this.locomotion = null;
    this.isSeated = false;
    if (this.vrm) {
      scene.remove(this.vrm.scene);
      VRMUtils.deepDispose(this.vrm.scene);
      this.vrm = null;
    }
    if (this.lookAtObj.parent) {
      this.lookAtObj.parent.remove(this.lookAtObj);
    }
    if (this.ringMesh) {
      scene.remove(this.ringMesh);
      this.ringMesh.geometry.dispose();
      this.ringMesh.material.dispose();
      this.ringMesh = null;
    }
    this.faceMeshes = [];
    this.hasFineMorphs = false;
  }

  _discoverFineFaceMorphs(root) {
    this.faceMeshes = [];
    this.hasFineMorphs = false;
    root.traverse((obj) => {
      if (obj.isMesh && obj.morphTargetDictionary && obj.morphTargetInfluences) {
        const keys = Object.keys(obj.morphTargetDictionary);
        const findKey = (suffix) => keys.find((k) => k.toLowerCase().endsWith(suffix.toLowerCase()));
        const candidates = {
          brwFun: findKey("Fcl_BRW_Fun"),
          brwJoy: findKey("Fcl_BRW_Joy"),
          brwSurprised: findKey("Fcl_BRW_Surprised"),
          brwSorrow: findKey("Fcl_BRW_Sorrow"),
          brwAngry: findKey("Fcl_BRW_Angry"),
          eyeFun: findKey("Fcl_Eye_Fun"),
          eyeJoy: findKey("Fcl_EYE_Joy"),
          eyeSurprised: findKey("Fcl_EYE_Surprised"),
          eyeSpread: findKey("Fcl_EYE_Spread"),
          eyeSorrow: findKey("Fcl_EYE_Sorrow"),
          mthUp: findKey("Fcl_MTH_Up"),
          mthDown: findKey("Fcl_MTH_Down"),
          mthFun: findKey("Fcl_MTH_Fun"),
        };
        const resolved = {};
        for (const [alias, fullKey] of Object.entries(candidates)) {
          if (fullKey !== undefined) {
            resolved[alias] = obj.morphTargetDictionary[fullKey];
            this.hasFineMorphs = true;
          }
        }
        if (Object.keys(resolved).length > 0) {
          this.faceMeshes.push({ mesh: obj, morphs: resolved });
        }
      }
    });
  }

  _setFineMorph(alias, value) {
    const v = Math.max(0, Math.min(1, value));
    for (const item of this.faceMeshes) {
      const idx = item.morphs[alias];
      if (idx !== undefined) {
        item.mesh.morphTargetInfluences[idx] = v;
      }
    }
  }

  _getBone(name) {
    return this.vrm?.humanoid?.getNormalizedBoneNode(name) || null;
  }

  _setExpr(name, value) {
    const em = this.vrm?.expressionManager;
    if (!em) return;
    em.setValue(name, Math.max(0, Math.min(1, value)));
  }

  setState(nextState, elapsed) {
    const prev = this.state;
    this.state = nextState || "idle";
    if (this.state === "thinking" && prev !== "thinking") {
      this.triggerGesture("think_chin", 3.6, elapsed);
      this.setEmotion("focused", 3.6);
    } else if (this.state === "listening" && prev !== "listening" && prev !== "speaking") {
      this.triggerGesture("nod_agree", 1.5, elapsed);
      this.setEmotion("relaxed", 2.6);
    }
  }

  setEmotion(name, holdSec = 3.2) {
    if (EMOTION_MAP[name]) {
      this.manualFaceTarget = EMOTION_MAP[name];
      this.manualFaceTimer = holdSec;
    }
  }

  triggerGesture(name, durationSec = 2.6, elapsed = 0) {
    if (!name || name === "idle_relaxed" || durationSec <= 0) {
      this.manualGesture = null;
      this.manualGestureTimer = 0;
      return;
    }
    const alias = { think: "think_chin", surprise: "surprise_soft", explain_one: "explain_open" }[name] || name;
    this.manualGesture = alias;
    this.manualGestureTimer = durationSec;
    this.activeActionStart = elapsed;
  }

  _sampleActiveAction(elapsed, isActiveSpeaker, activeAudio, activeTimeline) {
    if (this.manualGesture && this.manualGestureTimer > 0) {
      const localT = elapsed - this.activeActionStart;
      return {
        gesture: this.manualGesture,
        localT,
        duration: Math.max(0.5, this.manualGestureTimer + localT),
        face: this.manualFaceTarget || null,
      };
    }

    if (isActiveSpeaker && this.state === "speaking" && activeAudio && activeTimeline?.actions?.length) {
      const curT = activeAudio.currentTime || 0;
      let chosen = null;
      for (const act of activeTimeline.actions) {
        if (curT >= act.t && curT <= act.t + act.d) {
          chosen = act;
        }
      }
      if (chosen) {
        return {
          gesture: chosen.gesture,
          localT: curT - chosen.t,
          duration: chosen.d,
          face: chosen.face || null,
        };
      }
    }
    return null;
  }

  _gestureEnvelope(localT, duration) {
    if (duration <= 0.05) return 0;
    const p = Math.max(0, Math.min(1, localT / duration));
    const smoother = (u) => u * u * u * (u * (u * 6 - 15) + 10);
    if (p < 0.28) {
      return smoother(p / 0.28);
    }
    if (p < 0.66) return 1.0;
    return smoother((1.0 - p) / 0.34);
  }

  _updateLipSync(dt, isActiveSpeaker, engine) {
    let target = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
    let energy = 0;

    if (isActiveSpeaker && this.state === "speaking" && engine.analyser && engine.timeData) {
      engine.analyser.getFloatTimeDomainData(engine.timeData);
      let sumSq = 0;
      for (let i = 0; i < engine.timeData.length; i++) sumSq += engine.timeData[i] * engine.timeData[i];
      const rms = Math.sqrt(sumSq / engine.timeData.length);
      energy = Math.min(1, Math.max(0, (rms - 0.009) * 7.5));
    }

    const deltaE = Math.max(0, energy - this.prevVoiceEnergy);
    this.prevVoiceEnergy = energy;
    this.pitchAccent = Math.min(1, this.pitchAccent * Math.max(0, 1 - dt * 9) + deltaE * 2.6);
    this.voiceEnergy += (energy - this.voiceEnergy) * Math.min(1, dt * 16);

    let usedTimeline = false;
    if (isActiveSpeaker && this.state === "speaking" && engine.activeAudio && engine.activeTimeline?.visemes?.length) {
      const curT = engine.activeAudio.currentTime || 0;
      const list = engine.activeTimeline.visemes;
      for (let i = 0; i < list.length; i++) {
        const seg = list[i];
        if (curT >= seg.t && curT < seg.t + seg.d) {
          usedTimeline = true;
          if (seg.bmp) {
            target = { aa: 0, ih: 0, ou: 0.05, ee: 0, oh: 0 };
          } else {
            const localP = (curT - seg.t) / Math.max(0.02, seg.d);
            const syllableContour = 0.72 + 0.28 * Math.sin(localP * Math.PI);
            const gate = energy > 0.02 ? (0.58 + 0.48 * energy) : 0.15;
            const gain = Math.min(1.05, syllableContour * gate);
            for (const k of Object.keys(target)) {
              target[k] = (seg.v[k] || 0) * gain;
            }
          }
          break;
        }
      }
    } else if (isActiveSpeaker && this.state === "speaking" && energy > 0.03 && engine.freqData) {
      engine.analyser.getByteFrequencyData(engine.freqData);
      const sr = engine.audioCtx?.sampleRate || 48000;
      const binHz = sr / engine.analyser.fftSize;
      const bandAvg = (f0, f1) => {
        const i0 = Math.max(0, Math.floor(f0 / binHz));
        const i1 = Math.min(engine.freqData.length - 1, Math.ceil(f1 / binHz));
        let s = 0;
        for (let i = i0; i <= i1; i++) s += engine.freqData[i];
        return s / (Math.max(1, i1 - i0 + 1) * 255);
      };
      const bL = bandAvg(220, 620), bM1 = bandAvg(620, 1350), bM2 = bandAvg(1350, 2600), bH = bandAvg(2600, 4800);
      const tot = bL + bM1 + bM2 + bH + 1e-4;
      target.aa = Math.min(0.85, energy * (0.45 + (bM1 / tot) * 1.4));
      target.oh = Math.min(0.60, energy * Math.max(0, (bL / tot) * 1.1 - (bM2 / tot) * 0.4));
      target.ou = Math.min(0.55, energy * Math.max(0, (bL / tot) * 0.9 - (bM1 / tot) * 0.5));
      target.ee = Math.min(0.58, energy * ((bM2 / tot) * 1.3));
      target.ih = Math.min(0.50, energy * ((bH / tot) * 1.4));
    }

    for (const k of Object.keys(this.visemes)) {
      const isClosingToZero = usedTimeline && target[k] < 0.02;
      const rate = isClosingToZero ? 36 : (target[k] > this.visemes[k] ? 28 : 18);
      this.visemes[k] += (target[k] - this.visemes[k]) * Math.min(1, dt * rate);
      this._setExpr(k, this.visemes[k]);
    }
  }

  _updateMicroExpressionsAndBlink(dt, activeAct, isActiveSpeaker) {
    if (this.manualFaceTimer > 0) {
      this.manualFaceTimer -= dt;
      if (this.manualFaceTimer <= 0) this.manualFaceTarget = null;
    }

    let tgt = {
      smile: this.state === "listening" ? 0.36 : 0.27,
      eyeSmile: this.state === "listening" ? 0.28 : 0.21,
      eyeWide: 0.0,
      browUp: this.state === "listening" ? 0.18 : 0.06,
      browFurrow: this.state === "thinking" ? 0.26 : 0.0,
      browSad: 0.0,
      joyPulse: 0.0,
    };

    const cue = this.manualFaceTarget || activeAct?.face;
    if (cue) {
      tgt.smile = cue.smile ?? tgt.smile;
      tgt.eyeSmile = cue.eyeSmile ?? tgt.eyeSmile;
      tgt.eyeWide = cue.eyeWide ?? 0;
      tgt.browUp = cue.browUp ?? tgt.browUp;
      tgt.browFurrow = cue.browFurrow ?? 0;
      tgt.browSad = cue.browSad ?? 0;
      const pulseDecay = activeAct ? Math.max(0, 1 - (activeAct.localT || 0) / 0.95) : 0.6;
      tgt.joyPulse = (cue.joyPulse || 0) * pulseDecay;
    }

    if (isActiveSpeaker && this.state === "speaking") {
      tgt.browUp = Math.min(0.85, tgt.browUp + this.pitchAccent * 0.28);
    }

    for (const k of Object.keys(this.faceState)) {
      this.faceState[k] += (tgt[k] - this.faceState[k]) * Math.min(1, dt * 6.5);
    }

    const mouthOpen = Math.min(1, this.visemes.aa + this.visemes.oh + this.visemes.ou);
    const safeMouthSmile = this.faceState.smile * Math.max(0.18, 1 - mouthOpen * 0.78);

    this.blinkTimer -= dt;
    if (this.blinkTimer <= 0 && this.blinkPhase === 0) this.blinkPhase = 0.001;
    let blinkVal = 0;
    if (this.blinkPhase > 0) {
      this.blinkPhase += dt;
      const dur = 0.16;
      if (this.blinkPhase < dur) {
        blinkVal = Math.sin((this.blinkPhase / dur) * Math.PI);
      } else {
        this.blinkPhase = 0;
        if (this.doubleBlinkQueued) {
          this.doubleBlinkQueued = false;
          this.blinkTimer = 0.15;
        } else {
          this.doubleBlinkQueued = Math.random() < 0.20;
          this.blinkTimer = 2.8 + Math.random() * 3.6;
        }
      }
    }

    if (this.hasFineMorphs) {
      this._setExpr("happy", this.faceState.joyPulse * 0.65);
      this._setExpr("relaxed", 0);
      this._setExpr("angry", 0);
      this._setExpr("sad", 0);
      this._setExpr("surprised", 0);

      this._setFineMorph("brwFun", this.faceState.smile * 0.55);
      this._setFineMorph("brwSurprised", this.faceState.browUp);
      this._setFineMorph("brwAngry", this.faceState.browFurrow);
      this._setFineMorph("brwSorrow", this.faceState.browSad);

      this._setFineMorph("eyeFun", this.faceState.eyeSmile * (1 - blinkVal));
      this._setFineMorph("eyeSurprised", this.faceState.eyeWide * 0.65 * (1 - blinkVal));
      this._setFineMorph("eyeSpread", this.faceState.eyeWide * 0.45);
      this._setFineMorph("eyeSorrow", this.faceState.browSad * 0.65);

      this._setFineMorph("mthUp", safeMouthSmile * 0.72);
      this._setFineMorph("mthFun", safeMouthSmile * (1 - mouthOpen) * 0.38);
      this._setFineMorph("mthDown", this.faceState.browSad * 0.45 * (1 - mouthOpen));
    } else {
      this._setExpr("relaxed", this.faceState.smile * 0.65);
      this._setExpr("happy", this.faceState.joyPulse * 0.75);
      this._setExpr("surprised", this.faceState.eyeWide * 0.7);
      this._setExpr("sad", this.faceState.browSad * 0.7);
      this._setExpr("angry", this.faceState.browFurrow * 0.5);
    }

    this._setExpr("blink", blinkVal * Math.max(0.2, 1 - this.faceState.joyPulse));
  }

  _updateGaze(dt, activeAct, engine, lookTargetActor) {
    // 更新眼睛与头部世界坐标
    if (this.vrm?.lookAt) {
      this.vrm.lookAt.getLookAtWorldPosition(this.eyeWorldPos);
    }
    const head = this._getBone("head");
    if (head) {
      head.getWorldPosition(this.headWorldPos);
      if (!this.vrm?.lookAt) {
        this.eyeWorldPos.copy(this.headWorldPos);
        this.eyeWorldPos.y += 0.06;
      }
    }

    const w = engine.cameraGaze.weight;
    const gazeAway = (activeAct?.face?.gazeAway || (this.state === "thinking" ? 1 : 0)) * (1 - 0.55 * w);
    this.saccadeTimer -= dt;
    if (this.saccadeTimer <= 0) {
      this.saccadeTimer = gazeAway > 0.35 ? (0.9 + Math.random() * 1.1) : (1.5 + Math.random() * 2.4);
      if (gazeAway > 0.35) {
        this.saccadeTarget.x = (0.24 + (Math.random() - 0.5) * 0.12) * gazeAway;
        this.saccadeTarget.y = (0.16 + (Math.random() - 0.5) * 0.08) * gazeAway;
      } else {
        this.saccadeTarget.x = (Math.random() - 0.5) * 0.14;
        this.saccadeTarget.y = (Math.random() - 0.5) * 0.08;
      }
    }
    this.saccadeCurrent.x += (this.saccadeTarget.x - this.saccadeCurrent.x) * Math.min(1, dt * 8);
    this.saccadeCurrent.y += (this.saccadeTarget.y - this.saccadeCurrent.y) * Math.min(1, dt * 8);

    // 群聊社交视线：当需要看向同台另一位角色（如听众看发言者，或发言者回应某群友）
    let targetSocialYaw = 0;
    let targetSocialPitch = 0;
    if (lookTargetActor && lookTargetActor !== this && lookTargetActor.vrm) {
      const dx = lookTargetActor.eyeWorldPos.x - this.eyeWorldPos.x;
      const dz = lookTargetActor.eyeWorldPos.z - this.eyeWorldPos.z;
      const dy = lookTargetActor.eyeWorldPos.y - this.eyeWorldPos.y;
      const worldAngle = Math.atan2(dx, dz);
      let relYaw = worldAngle - this.baseRotY;
      while (relYaw > Math.PI) relYaw -= Math.PI * 2;
      while (relYaw < -Math.PI) relYaw += Math.PI * 2;
      // 柔和限制转头幅度，既一眼看出在看对方，又不至于背对镜头
      targetSocialYaw = Math.max(-0.52, Math.min(0.52, relYaw * 0.62));
      targetSocialPitch = Math.max(-0.15, Math.min(0.15, dy * 0.35));

      this.lookAtObj.position.lerp(
        new THREE.Vector3(
          lookTargetActor.eyeWorldPos.x + this.saccadeCurrent.x * 0.08,
          lookTargetActor.eyeWorldPos.y + this.saccadeCurrent.y * 0.06,
          lookTargetActor.eyeWorldPos.z
        ),
        Math.min(1, dt * 8)
      );
    } else {
      const gx = engine.smoothPointer.x * (1 - w) + engine.cameraGaze.smoothX * w;
      const gy = engine.smoothPointer.y * (1 - w) + engine.cameraGaze.smoothY * w;
      const calX = engine.gazeCalibration.offsetX;
      const calY = engine.gazeCalibration.offsetY;
      const spanX = 0.55 + 0.85 * w;
      const spanY = 0.48 + 0.72 * w;
      const calSpanX = 1.65;
      const calSpanY = 2.15;
      const sacScale = 1 - 0.72 * w;
      const depthPull = w * (engine.cameraGaze.smoothProx - 0.35) * 0.25;

      const manualCamLift = engine.camera.position.y - engine.defaultCamPos.y;
      const baseAnchorY = this.eyeWorldPos.y + 0.05 + manualCamLift * 0.65;

      this.lookAtObj.position
        .set(engine.camera.position.x, baseAnchorY, engine.camera.position.z)
        .addScaledVector(engine._camRight, gx * spanX + calX * calSpanX + this.saccadeCurrent.x * sacScale)
        .addScaledVector(engine._camUp, gy * spanY + calY * calSpanY + this.saccadeCurrent.y * sacScale)
        .addScaledVector(engine._camForward, -depthPull);
    }

    this.socialYaw += (targetSocialYaw - this.socialYaw) * Math.min(1, dt * 5.0);
    this.socialPitch += (targetSocialPitch - this.socialPitch) * Math.min(1, dt * 5.0);
  }

  _updateBiomechanics(dt, activeAct, isActiveSpeaker, engine) {
    if (!this.vrm) return;
    if (this.manualGestureTimer > 0) {
      this.manualGestureTimer -= dt;
      if (this.manualGestureTimer <= 0) this.manualGesture = null;
    }

    const t = engine.elapsed + this.phaseOffset;
    const breath = Math.sin(t * 1.32) * 0.72 + Math.sin(t * 2.17) * 0.28;
    const organicX = Math.sin(t * 0.52) * 0.62 + Math.sin(t * 0.89) * 0.38;
    const organicZ = Math.sin(t * 0.41) * 0.65 + Math.sin(t * 0.97) * 0.35;
    const sway = Math.sin(t * 0.34) * 0.65 + Math.sin(t * 0.57) * 0.35;
    const swayYaw = Math.sin(t * 0.27 + 0.8) * 0.65 + Math.sin(t * 0.49) * 0.35;
    const armWaveL = Math.sin(t * 0.73 + 0.4) * 0.6 + Math.sin(t * 1.19) * 0.4;
    const armWaveR = Math.sin(t * 0.68 + 1.9) * 0.6 + Math.sin(t * 1.11) * 0.4;
    const asym = this.idleAsymSign || 1;

    const w = engine.cameraGaze.weight;
    const vrmAxisSign = this.vrm?.meta?.metaVersion === "1" ? -1 : 1;
    const camX = engine.cameraGaze.smoothX;
    const camY = engine.cameraGaze.smoothY;
    const camRoll = engine.cameraGaze.smoothRoll;
    const idleDriftScale = 1 - 0.55 * w;

    const socialBlend = Math.min(1, Math.abs(this.socialYaw) * 2.2);
    const camTrackWeight = 1 - socialBlend * 0.85;

    // 柔和的重心微移（Contrapposto S型放松站姿，避免僵硬立正）
    const hipRoll = (0.018 * sway + 0.008 * organicZ) * idleDriftScale;
    let hips = [
      -0.008 * breath,
      (0.032 * swayYaw + 0.018 * organicX) * idleDriftScale,
      hipRoll,
    ];
    let spine = [
      0.018 + 0.019 * breath,
      (0.020 * organicX - 0.012 * swayYaw) * idleDriftScale + camX * 0.055 * w * camTrackWeight + this.socialYaw * 0.14,
      -0.015 * sway * idleDriftScale + 0.010 * organicZ,
    ];
    let chest = [
      0.024 * breath,
      (0.022 * Math.sin(t * 0.37) - 0.008 * swayYaw) * idleDriftScale + camX * 0.105 * w * camTrackWeight + this.socialYaw * 0.24,
      -0.010 * sway * idleDriftScale - 0.008 * organicZ,
    ];
    let upperChest = [
      0.014 * breath,
      0.008 * organicX * idleDriftScale,
      -0.004 * organicZ,
    ];

    const calX = engine.gazeCalibration.offsetX;
    const calY = engine.gazeCalibration.offsetY;
    const speechNod = (isActiveSpeaker && this.state === "speaking")
      ? (-this.pitchAccent * 0.085 - this.voiceEnergy * 0.032 * Math.sin(t * 5.0))
      : 0;
    const trackYaw = (engine.smoothPointer.x * 0.16 * (1 - w) + camX * 0.42 * w + calX * 0.20) * camTrackWeight;
    const trackPitch = (engine.smoothPointer.y * 0.08 * (1 - w) + camY * 0.27 * w + calY * 0.16) * camTrackWeight;
    const trackRoll = camRoll * 0.12 * w * camTrackWeight;

    let headPitch = 0.014 * Math.sin(t * 0.88) - 0.010 * breath + trackPitch + speechNod + this.socialPitch;
    let headYaw = 0.042 * organicX * idleDriftScale + trackYaw + this.socialYaw * 0.72;
    let headRoll = (0.036 * organicZ + 0.022 * sway) * idleDriftScale + trackRoll;

    // 放松自然的垂肩微曲臂站姿（略带左右不对称与异步呼吸微动，告别木偶对称感）
    const basePose = {
      lSho: [0.01, -0.025, 0.072 - 0.016 * breath + 0.008 * sway],
      rSho: [0.01, 0.025, -0.072 + 0.016 * breath + 0.008 * sway],
      lUp: [
        0.085 + 0.022 * armWaveL + (asym > 0 ? 0.025 : 0),
        0.045 + 0.018 * armWaveL,
        1.315 - 0.022 * breath + 0.015 * sway,
      ],
      rUp: [
        0.095 + 0.022 * armWaveR + (asym < 0 ? 0.025 : 0),
        -0.045 - 0.018 * armWaveR,
        -1.310 + 0.022 * breath + 0.015 * sway,
      ],
      lLow: [0.05, -0.34 - (asym > 0 ? 0.07 : 0) - 0.035 * armWaveL, 0.07],
      rLow: [0.05, 0.30 + (asym < 0 ? 0.07 : 0) + 0.035 * armWaveR, -0.07],
      lHand: [0.04, 0.06, 0.10 + 0.03 * armWaveL],
      rHand: [0.04, -0.06, -0.10 - 0.03 * armWaveR],
      curlL: 0.38 + 0.03 * armWaveL,
      curlR: 0.35 + 0.03 * armWaveR,
      idxExtR: 0.0,
    };

    const gPose = { ...basePose };
    let env = 0;

    if (activeAct) {
      const g = activeAct.gesture;
      const gt = activeAct.localT || 0;
      env = this._gestureEnvelope(gt, activeAct.duration || 2.0);
      const tiltCue = activeAct.face?.tilt || 0;
      const nodCue = activeAct.face?.nod || 0;

      headRoll += tiltCue * env;
      headPitch += -nodCue * 0.12 * Math.sin(Math.min(1, gt / 0.60) * Math.PI) * env;

      const beat = Math.sin(gt * 4.2) * (0.04 + this.voiceEnergy * 0.085);

      if (g === "wave") {
        const wv = Math.sin(gt * 5.8);
        gPose.rSho = [0.01, 0.02, 0.06];
        gPose.rUp = [0.96, -0.14, -0.58];
        gPose.rLow = [0.02, 1.46 + wv * 0.20, -0.10];
        gPose.rHand = [0.04, -0.06, wv * 0.16];
        gPose.curlR = 0.08;
        gPose.lUp = [0.14, 0.05, 1.28];
        gPose.lLow = [0.06, -0.44, 0.08];
        spine[2] -= 0.022 * env;
        chest[1] -= 0.04 * env;
        headRoll += 0.055 * env;
      } else if (g === "self_chest") {
        gPose.rSho = [0.01, 0.02, 0.02];
        gPose.rUp = [0.54, -0.28, -1.08];
        gPose.rLow = [0.18, 1.66, -0.20];
        gPose.rHand = [0.15, -0.30, -0.14];
        gPose.curlR = 0.24;
        spine[0] -= 0.02 * env;
        chest[1] -= 0.03 * env;
      } else if (g === "ask_user") {
        gPose.rSho = [0.01, 0.02, 0.01];
        gPose.rUp = [0.48 + beat * 0.45, -0.10, -1.06];
        gPose.rLow = [0.06, 1.10 + beat * 0.35, -0.18];
        gPose.rHand = [0.18, -0.32, -0.18];
        gPose.curlR = 0.14;
        spine[0] -= 0.03 * env;
        headRoll += 0.035 * env;
      } else if (g === "point_list") {
        gPose.rSho = [0.01, 0.02, 0.03];
        gPose.rUp = [0.58 + beat * 0.5, -0.16, -0.98];
        gPose.rLow = [0.10, 1.42 + beat * 0.4, -0.14];
        gPose.rHand = [0.08, -0.12, -0.10];
        gPose.curlR = 0.46;
        gPose.idxExtR = 0.40;
      } else if (g === "explain_open") {
        gPose.rSho = [0.01, 0.02, 0.01];
        gPose.rUp = [0.46 + beat * 0.85, -0.14, -1.06];
        gPose.rLow = [0.08, 1.22 + beat * 0.5, -0.15];
        gPose.rHand = [0.12, -0.22, -0.12 + beat * 0.65];
        gPose.curlR = 0.18;
        gPose.lUp = [0.20, 0.06, 1.24];
        gPose.lLow = [0.08, -0.52, 0.10];
        chest[1] -= 0.035 * env;
      } else if (g === "explain_both") {
        gPose.lSho = [0.01, -0.02, -0.01];
        gPose.rSho = [0.01, 0.02, 0.01];
        gPose.lUp = [0.44 + beat * 0.7, 0.14, 1.06 - beat * 0.25];
        gPose.rUp = [0.44 + beat * 0.7, -0.14, -1.06 + beat * 0.25];
        gPose.lLow = [0.08, -1.16 - beat * 0.35, 0.16];
        gPose.rLow = [0.08, 1.16 + beat * 0.35, -0.16];
        gPose.lHand = [0.10, 0.22, 0.12];
        gPose.rHand = [0.10, -0.22, -0.12];
        gPose.curlL = 0.17;
        gPose.curlR = 0.17;
      } else if (g === "weigh_contrast") {
        const alt = Math.sin(gt * 3.4) * 0.14;
        gPose.lUp = [0.42 + alt, 0.14, 1.08];
        gPose.rUp = [0.42 - alt, -0.14, -1.08];
        gPose.lLow = [0.08, -1.16 - alt * 0.7, 0.16];
        gPose.rLow = [0.08, 1.16 + alt * 0.7, -0.16];
        gPose.lHand = [0.12, 0.25, 0.10];
        gPose.rHand = [0.12, -0.25, -0.10];
        gPose.curlL = 0.18;
        gPose.curlR = 0.18;
        chest[2] += alt * 0.12 * env;
      } else if (g === "beat_emphasis") {
        const stroke = Math.sin(Math.min(1, gt / 0.50) * Math.PI);
        gPose.rUp = [0.42 + stroke * 0.14, -0.14, -1.08];
        gPose.rLow = [0.08, 1.18 + stroke * 0.22, -0.14];
        gPose.rHand = [0.10, -0.18, -0.18 * stroke];
        gPose.curlR = 0.22;
      } else if (g === "think_chin") {
        gPose.rSho = [0.01, 0.02, 0.04];
        gPose.rUp = [0.68, -0.26, -0.94];
        gPose.rLow = [0.16, 1.82, -0.16];
        gPose.rHand = [0.20, -0.15, -0.12];
        gPose.curlR = 0.38;
        gPose.lUp = [0.28, 0.15, 1.16];
        gPose.lLow = [0.08, -0.95, 0.12];
        headPitch += 0.05 * env;
        headYaw += 0.07 * env;
        headRoll -= 0.04 * env;
      } else if (g === "empathy_soft") {
        gPose.lUp = [0.38, 0.20, 1.12];
        gPose.rUp = [0.38, -0.20, -1.12];
        gPose.lLow = [0.12, -1.32, 0.14];
        gPose.rLow = [0.12, 1.32, -0.14];
        gPose.curlL = 0.25;
        gPose.curlR = 0.25;
        headPitch -= 0.04 * env;
        headRoll += 0.045 * env;
      } else if (g === "surprise_soft") {
        gPose.lSho = [0.01, -0.02, -0.05];
        gPose.rSho = [0.01, 0.02, 0.05];
        gPose.lUp = [0.46, 0.10, 0.98];
        gPose.rUp = [0.46, -0.10, -0.98];
        gPose.lLow = [0.12, -1.36, 0.18];
        gPose.rLow = [0.12, 1.36, -0.18];
        gPose.curlL = 0.12;
        gPose.curlR = 0.12;
        spine[0] += 0.028 * env;
      } else if (g === "nod_agree") {
        spine[0] -= 0.025 * env;
        gPose.lUp = [0.16, 0.06, 1.26];
        gPose.rUp = [0.16, -0.06, -1.26];
        gPose.lLow = [0.07, -0.48, 0.09];
        gPose.rLow = [0.07, 0.44, -0.09];
      }
    }

    const mix = (a, b) => [
      a[0] + (b[0] - a[0]) * env,
      a[1] + (b[1] - a[1]) * env,
      a[2] + (b[2] - a[2]) * env,
    ];

    const applySpring = (boneName, targetArr) => {
      const sp = this.springs[boneName];
      const bone = this._getBone(boneName);
      if (!sp || !bone) return;
      sp.step(targetArr[0], targetArr[1], targetArr[2], dt);
      bone.rotation.set(sp.x * vrmAxisSign, sp.y, sp.z * vrmAxisSign);
    };

    applySpring("hips", hips);
    applySpring("leftUpperLeg", [0, 0, -hipRoll]);
    applySpring("rightUpperLeg", [0, 0, -hipRoll]);
    applySpring("spine", spine);
    applySpring("chest", chest);
    applySpring("upperChest", upperChest);
    applySpring("neck", [headPitch * 0.42, headYaw * 0.42, headRoll * 0.36]);
    applySpring("head", [headPitch * 0.58, headYaw * 0.58, headRoll * 0.64]);

    applySpring("leftShoulder", mix(basePose.lSho, gPose.lSho));
    applySpring("rightShoulder", mix(basePose.rSho, gPose.rSho));
    applySpring("leftUpperArm", mix(basePose.lUp, gPose.lUp));
    applySpring("rightUpperArm", mix(basePose.rUp, gPose.rUp));
    applySpring("leftLowerArm", mix(basePose.lLow, gPose.lLow));
    applySpring("rightLowerArm", mix(basePose.rLow, gPose.rLow));
    applySpring("leftHand", mix(basePose.lHand, gPose.lHand));
    applySpring("rightHand", mix(basePose.rHand, gPose.rHand));

    const tgtCurlL = basePose.curlL + (gPose.curlL - basePose.curlL) * env;
    const tgtCurlR = basePose.curlR + (gPose.curlR - basePose.curlR) * env;
    const tgtIdxExt = gPose.idxExtR * env;
    this.fingerCurlL += (tgtCurlL - this.fingerCurlL) * Math.min(1, dt * 10);
    this.fingerCurlR += (tgtCurlR - this.fingerCurlR) * Math.min(1, dt * 10);
    this.indexExtendR += (tgtIdxExt - this.indexExtendR) * Math.min(1, dt * 12);

    for (const grp of FINGER_GROUPS) {
      for (const joint of ["Proximal", "Intermediate", "Distal"]) {
        const bl = this._getBone(`left${grp.prefix}${joint}`);
        const br = this._getBone(`right${grp.prefix}${joint}`);
        if (grp.prefix === "Thumb") {
          if (bl) bl.rotation.y = -this.fingerCurlL * 0.6;
          if (br) br.rotation.y = this.fingerCurlR * 0.6;
        } else {
          if (bl) bl.rotation.z = this.fingerCurlL * grp.ratio * vrmAxisSign;
          let cr = this.fingerCurlR * grp.ratio;
          if (grp.prefix === "Index") cr = Math.max(0.03, cr - this.indexExtendR);
          if (br) br.rotation.z = -cr * vrmAxisSign;
        }
      }
    }

    // 脚下聚光环动态脉冲
    if (this.ringMesh) {
      const targetGlow = (isActiveSpeaker && this.state === "speaking") ? 1.0 : 0.0;
      this.ringGlow += (targetGlow - this.ringGlow) * Math.min(1, dt * 7);
      const pulse = 1.0 + Math.sin(engine.elapsed * 5.0) * 0.08 * this.ringGlow + this.voiceEnergy * 0.14 * this.ringGlow;
      this.ringMesh.scale.set(pulse, pulse, 1);
      this.ringMesh.material.opacity = 0.14 + 0.56 * this.ringGlow;
    }
  }

  _resetAnimRig() {
    if (!this._animRigNodes) return;
    for (const [bn, proxy] of this._animRigNodes.entries()) {
      proxy.quaternion.identity();
      if (bn === "hips") proxy.position.copy(this.restHipsPos);
      else proxy.position.set(0, 0, 0);
    }
  }

  _captureVisualPoseSnapshot() {
    if (!this.vrm) return;
    this._poseSnapQuats.clear();
    for (const bn of FULLBODY_BONE_NAMES) {
      const bone = this._getBone(bn);
      if (bone) {
        this._poseSnapQuats.set(bn, bone.quaternion.clone());
      }
    }
    const hips = this._getBone("hips");
    if (hips) {
      this._poseSnapHipsPos.copy(hips.position);
    } else {
      this._poseSnapHipsPos.copy(this.restHipsPos);
    }
    this._hasPoseSnap = true;
  }

  _clearMixerAction() {
    if (this.mixer) {
      try { this.mixer.stopAllAction(); } catch (_) {}
      if (this._motionClip) {
        try { this.mixer.uncacheClip(this._motionClip); } catch (_) {}
      }
    }
    this.motionAction = null;
    this._motionClip = null;
    this._motionAnimatedBones.clear();
    this._motionHasHipsPos = false;
    this._resetAnimRig();
  }

  /** 在当前角色上播放标准 VRMA / Mixamo 重定向后的 AnimationClip */
  playMotionClip(clip, meta = {}) {
    if (!this.vrm || !this.mixer || !clip) return;
    // 1) 切换前抓取当前真实渲染骨骼姿态，确保动作切换首帧 0 跳变
    this._captureVisualPoseSnapshot();

    // 2) 清理旧动画动作与缓存，杜绝残留 action 叠加竞争
    this._clearMixerAction();

    // 3) 记录本动作实际驱动的骨骼集合，避免 20 骨动作污染未含轨道的手指/脚趾
    const nodeToBone = new Map();
    for (const [bn, proxy] of this._animRigNodes.entries()) {
      nodeToBone.set(proxy.name, bn);
    }
    const hipsProxyName = this._animRigNodes.get("hips")?.name;
    for (const tr of clip.tracks || []) {
      const dot = tr.name.lastIndexOf(".");
      if (dot <= 0) continue;
      const nName = tr.name.slice(0, dot);
      const prop = tr.name.slice(dot + 1);
      if (prop === "quaternion") {
        const bn = nodeToBone.get(nName);
        if (bn) this._motionAnimatedBones.add(bn);
      } else if (prop === "position" && nName === hipsProxyName) {
        this._motionHasHipsPos = true;
      }
    }

    const nextAction = this.mixer.clipAction(clip);
    const loop = !!meta.loop;
    const timeScale = Math.max(0.1, meta.timeScale || 1.0);
    nextAction.reset();
    nextAction.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, loop ? Infinity : 1);
    nextAction.clampWhenFinished = true;
    nextAction.timeScale = timeScale;
    if (meta.startOffset && clip.duration > 0.2) {
      nextAction.time = meta.startOffset % clip.duration;
    }
    nextAction.enabled = true;
    nextAction.setEffectiveWeight(1.0);
    nextAction.play();
    // 立即求值第 0 帧到隔离的 _animRig，保证首帧过渡目标完整无缺
    this.mixer.update(0);

    this.motionAction = nextAction;
    this._motionClip = clip;
    const effectiveDur = Math.max(0.4, (clip.duration || 2.0) / timeScale);
    const fadeInSec = Math.max(0.12, meta.fadeSec ?? 0.30);
    const fadeOutSec = Math.max(0.16, meta.fadeOutSec ?? 0.38);
    this.motionMeta = {
      url: meta.url || "",
      label: meta.label || clip.name || "全身动作",
      loop,
      seat: !!meta.seat,
      duration: effectiveDur,
      fadeInSec,
      fadeOutSec,
      onComplete: typeof meta.onComplete === "function" ? meta.onComplete : null,
    };
    this.motionBlend = 1.0;
    this.motionFadingOut = false;
    this.motionPlayTime = 0;
    this._transElapsed = 0;
    this._transDuration = fadeInSec;
    this._fadeOutElapsed = 0;
    this._fadeOutDuration = fadeOutSec;
    this._fadeOutStartBlend = 1.0;
  }

  stopMotion(immediate = false) {
    this._motionReqId++;
    if (!this.motionAction) {
      this._clearMixerAction();
      this.motionBlend = 0;
      this.motionMeta = null;
      this.motionFadingOut = false;
      this._hasPoseSnap = false;
      this.seatedUpperBlend = 0;
      this._resetLowerBodyAndHips();
      return;
    }
    if (immediate) {
      this._clearMixerAction();
      this.motionMeta = null;
      this.motionBlend = 0;
      this.motionFadingOut = false;
      this._hasPoseSnap = false;
      this.seatedUpperBlend = 0;
      this._resetLowerBodyAndHips();
    } else if (!this.motionFadingOut) {
      this.motionFadingOut = true;
      this._fadeOutElapsed = 0;
      this._fadeOutDuration = Math.max(0.16, this.motionMeta?.fadeOutSec || 0.36);
      this._fadeOutStartBlend = this.motionBlend;
    }
  }

  _resetLowerBodyAndHips() {
    if (!this.vrm) return;
    const hips = this._getBone("hips");
    if (hips) hips.position.copy(this.restHipsPos);
    for (const bn of ["leftLowerLeg", "rightLowerLeg", "leftFoot", "rightFoot", "leftToes", "rightToes"]) {
      const b = this._getBone(bn);
      if (b) b.rotation.set(0, 0, 0);
    }
  }

  _updateLocomotion(dt, engine) {
    const loc = this.locomotion;
    if (!loc || !this.vrm) return;
    loc.elapsed += dt;

    if (loc.phase === "walk") {
      const p = Math.min(1, loc.elapsed / Math.max(0.05, loc.walkDur));
      const ease = p * p * (3 - 2 * p);
      this.basePos.lerpVectors(loc.fromPos, loc.toPos, ease);
      const diffYaw = shortestAngleDiff(this.baseRotY, loc.walkYaw);
      this.baseRotY += diffYaw * Math.min(1, dt * 11);
      this.vrm.scene.position.copy(this.basePos);
      this.vrm.scene.rotation.y = (this.vrmFacingOffset || 0) + this.baseRotY;
      if (this.ringMesh) this.ringMesh.position.set(this.basePos.x, 0.015, this.basePos.z);

      if (p >= 1) {
        loc.phase = "turn";
        loc.elapsed = 0;
        loc.turnFromYaw = this.baseRotY;
      }
    } else if (loc.phase === "turn") {
      const p = Math.min(1, loc.elapsed / Math.max(0.05, loc.turnDur));
      const ease = p * p * (3 - 2 * p);
      this.baseRotY = loc.turnFromYaw + shortestAngleDiff(loc.turnFromYaw, loc.finalRotY) * ease;
      this.vrm.scene.position.copy(loc.toPos);
      this.vrm.scene.rotation.y = (this.vrmFacingOffset || 0) + this.baseRotY;
      if (this.ringMesh) this.ringMesh.position.set(loc.toPos.x, 0.015, loc.toPos.z);

      if (p >= 1) {
        const onArrive = loc.onArrive;
        this.basePos.copy(loc.toPos);
        this.baseRotY = loc.finalRotY;
        this.locomotion = null;
        if (typeof onArrive === "function") onArrive(this, engine);
      }
    }
  }

  update(dt, engine, isActiveSpeaker, lookTargetActor) {
    if (!this.vrm) return;
    this._updateLocomotion(dt, engine);

    const activeAct = this._sampleActiveAction(engine.elapsed, isActiveSpeaker, engine.activeAudio, engine.activeTimeline);
    this._updateLipSync(dt, isActiveSpeaker, engine);
    this._updateMicroExpressionsAndBlink(dt, activeAct, isActiveSpeaker);
    this._updateGaze(dt, activeAct, engine, lookTargetActor);

    const hasMotion = !!this.motionAction && !!this.mixer;
    if (hasMotion) {
      const meta = this.motionMeta || {};
      this.motionPlayTime += dt;

      if (!meta.loop && !this.motionFadingOut) {
        const rem = (meta.duration || 1.0) - this.motionPlayTime;
        const fadeTrigger = Math.min(meta.fadeOutSec || 0.36, (meta.duration || 1.0) * 0.32);
        if (rem <= fadeTrigger) {
          this.motionFadingOut = true;
          this._fadeOutElapsed = 0;
          this._fadeOutDuration = Math.max(0.16, meta.fadeOutSec || 0.36);
          this._fadeOutStartBlend = this.motionBlend;
        }
      }

      if (this.motionFadingOut) {
        this._fadeOutElapsed += dt;
        const p = Math.min(1, this._fadeOutElapsed / Math.max(0.12, this._fadeOutDuration || 0.36));
        const easeOut = 1 - p * p * (3 - 2 * p);
        this.motionBlend = this._fadeOutStartBlend * easeOut;
      } else {
        this.motionBlend = 1.0;
      }

      // 1) 在隔离镜像骨架 _animRig 上采样 VRMA / Mixamo 骨骼动画（永不被程序化写入污染）
      this.mixer.update(dt);

      // 2) 计算程序化呼吸/眼神/说话手势姿态，并与全身动作平滑融合
      this._resetLowerBodyAndHips();
      this._updateBiomechanics(dt, activeAct, isActiveSpeaker, engine);

      const b = this.motionBlend;
      const seatedTalking = this.isSeated && meta.seat && (
        (isActiveSpeaker && this.state === "speaking") ||
        (this.manualGesture && this.manualGestureTimer > 0)
      );
      const targetUpperEnv = seatedTalking && activeAct
        ? this._gestureEnvelope(activeAct.localT || 0, activeAct.duration || 2.0)
        : 0;
      this.seatedUpperBlend += (targetUpperEnv - this.seatedUpperBlend) * Math.min(1, dt * 7.5);

      const hipsBone = this._getBone("hips");
      const hipsProxy = this._animRigNodes.get("hips");
      if (hipsBone && hipsProxy && this._motionHasHipsPos) {
        hipsBone.position.lerpVectors(this.restHipsPos, hipsProxy.position, b);
      }

      for (const bn of this._motionAnimatedBones) {
        const bone = this._getBone(bn);
        const proxy = this._animRigNodes.get(bn);
        if (!bone || !proxy) continue;
        let w = b;
        if (this.isSeated && meta.seat) {
          // 落座时保留实时转头注视与点头，开口说话或触发手势时平滑融合上半身手势
          if (bn === "head") w = b * 0.22;
          else if (bn === "neck") w = b * 0.35;
          else if (UPPER_GESTURE_BONES.has(bn) && this.seatedUpperBlend > 0.005) {
            w = b * (1.0 - this.seatedUpperBlend * 0.78);
          }
        } else if (bn === "head" && !this.locomotion) {
          w = b * 0.88;
        }
        this._tmpQuat.copy(bone.quaternion).slerp(proxy.quaternion, w);
        bone.quaternion.copy(this._tmpQuat);
      }

      // 3) 动作切入平滑过渡：从切换前真实渲染快照经三次平滑曲线过渡到当前目标姿态，消除首帧跳变
      if (this._hasPoseSnap) {
        this._transElapsed += dt;
        const rawU = this._transDuration > 0 ? Math.min(1, this._transElapsed / this._transDuration) : 1;
        const u = rawU * rawU * (3 - 2 * rawU);
        if (rawU < 1) {
          for (const [bn, snapQ] of this._poseSnapQuats.entries()) {
            const bone = this._getBone(bn);
            if (!bone) continue;
            this._tmpQuat.copy(snapQ).slerp(bone.quaternion, u);
            bone.quaternion.copy(this._tmpQuat);
          }
          if (hipsBone) {
            hipsBone.position.lerpVectors(this._poseSnapHipsPos, hipsBone.position, u);
          }
        } else {
          this._hasPoseSnap = false;
        }
      }

      if (this.motionFadingOut && this.motionBlend <= 0.001) {
        const onDone = meta.onComplete;
        this._clearMixerAction();
        this.motionMeta = null;
        this.motionBlend = 0;
        this.motionFadingOut = false;
        this._hasPoseSnap = false;
        this.seatedUpperBlend = 0;
        this._resetLowerBodyAndHips();
        if (typeof onDone === "function") onDone(this, engine);
      }
    } else {
      this.seatedUpperBlend = 0;
      this._resetLowerBodyAndHips();
      this._updateBiomechanics(dt, activeAct, isActiveSpeaker, engine);
    }

    this.vrm.update(dt);
  }
}

export class Avatar3DEngine {
  constructor(containerEl, onStatus = () => {}) {
    this.container = containerEl;
    this.onStatus = onStatus;

    this.groupMode = false;
    this.dramaMode = false;
    this.actors = new Map(); // id -> AvatarActor
    this.singleActorId = "solo";
    this.activeSpeakerId = "solo";
    this.speakTargetId = "user";

    this.clock = new THREE.Clock();
    this.elapsed = 0;

    // 当前正在播放的语音对象与精确时间轴
    this.activeAudio = null;
    this.activeTimeline = null;

    // 视线追踪 + 摄像头实时人脸注视追踪
    this.pointer = { x: 0, y: 0 };
    this.smoothPointer = { x: 0, y: 0 };
    this.cameraGaze = {
      active: false,
      detected: false,
      x: 0,
      y: 0,
      proximity: 0.35,
      roll: 0,
      weight: 0,
      smoothX: 0,
      smoothY: 0,
      smoothProx: 0.35,
      smoothRoll: 0,
    };
    this.gazeCalibration = { offsetX: 0, offsetY: 0 };
    this._camRight = new THREE.Vector3();
    this._camUp = new THREE.Vector3();
    this._camForward = new THREE.Vector3();
    this._projVec = new THREE.Vector3();
    this._raycaster = new THREE.Raycaster();
    this._clickNdc = new THREE.Vector2();
    this._pointerDownPos = null;

    this.onNameplatesUpdate = null;
    this.onActorClick = null;
    this.onMotionStateChange = null;

    // 全身动作库缓存与客厅落座状态
    this.motionAssetCache = new Map();
    this.isSeatedMode = false;
    this.currentMotionMeta = null;
    this._camGlide = null;

    // 音频实时分析器
    this.audioCtx = null;
    this.analyser = null;
    this.timeData = null;
    this.freqData = null;
    this.connectedSources = new WeakMap();

    this.defaultCamPos = new THREE.Vector3(0, 1.38, 1.60);
    this.defaultTarget = new THREE.Vector3(0, 1.34, 0);
    this._desiredCamTargetX = 0;
    this._camFocusActive = false;

    // 3D 场景预设：默认温馨居家客厅 ("living_day" | "living_evening" | "studio")
    this.scenePreset = "living_day";
    this._sceneRefs = {};

    this._initScene();
    this._bindEvents();
    this._animate();
  }

  get vrm() {
    return this.actors.get(this.singleActorId)?.vrm || null;
  }

  _makeWoodTexture() {
    const c = document.createElement("canvas");
    c.width = 512;
    c.height = 512;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#b8895e";
    ctx.fillRect(0, 0, 512, 512);
    const plankCount = 8;
    const ph = 512 / plankCount;
    const tones = ["#bc8d62", "#b38358", "#c2946a", "#ab7b51", "#ba8a5f", "#b08055"];
    for (let i = 0; i < plankCount; i++) {
      ctx.fillStyle = tones[i % tones.length];
      ctx.fillRect(0, i * ph, 512, ph - 2);
      // 木纹细丝
      for (let g = 0; g < 18; g++) {
        ctx.strokeStyle = g % 2 === 0 ? "rgba(92,58,30,0.10)" : "rgba(255,232,205,0.08)";
        ctx.lineWidth = 1 + (g % 2);
        ctx.beginPath();
        const y0 = i * ph + 4 + ((g * 7) % Math.max(8, ph - 8));
        ctx.moveTo(0, y0);
        ctx.bezierCurveTo(170, y0 + Math.sin(g + i) * 4, 340, y0 - Math.cos(g) * 4, 512, y0);
        ctx.stroke();
      }
      // 拼接缝
      ctx.fillStyle = "rgba(74,46,24,0.34)";
      ctx.fillRect(0, (i + 1) * ph - 2, 512, 2);
      const jointX = ((i * 197 + 90) % 440) + 36;
      ctx.fillRect(jointX, i * ph, 2, ph);
    }
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(5, 4);
    return tex;
  }

  _makeRugTexture() {
    const c = document.createElement("canvas");
    c.width = 512;
    c.height = 512;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#efe6d8";
    ctx.fillRect(0, 0, 512, 512);
    // 编织肌理
    for (let y = 0; y < 512; y += 6) {
      ctx.fillStyle = y % 12 === 0 ? "rgba(182,162,138,0.16)" : "rgba(255,252,245,0.22)";
      ctx.fillRect(0, y, 512, 2);
    }
    for (let x = 0; x < 512; x += 8) {
      ctx.fillStyle = "rgba(170,150,126,0.10)";
      ctx.fillRect(x, 0, 2, 512);
    }
    // 北欧简约几何暗纹边框
    ctx.strokeStyle = "rgba(155,132,108,0.38)";
    ctx.lineWidth = 6;
    ctx.strokeRect(24, 24, 464, 464);
    ctx.strokeStyle = "rgba(186,154,122,0.26)";
    ctx.lineWidth = 3;
    ctx.strokeRect(42, 42, 428, 428);
    // 中心轻菱形纹
    ctx.strokeStyle = "rgba(165,142,116,0.18)";
    ctx.lineWidth = 2;
    for (let x = 96; x <= 416; x += 80) {
      for (let y = 96; y <= 416; y += 80) {
        ctx.beginPath();
        ctx.moveTo(x, y - 24);
        ctx.lineTo(x + 24, y);
        ctx.lineTo(x, y + 24);
        ctx.lineTo(x - 24, y);
        ctx.closePath();
        ctx.stroke();
      }
    }
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  _makeFabricTexture(baseHex = "#e7ddd1", stripeRgba = "rgba(150,132,115,0.11)") {
    const c = document.createElement("canvas");
    c.width = 256;
    c.height = 256;
    const ctx = c.getContext("2d");
    ctx.fillStyle = baseHex;
    ctx.fillRect(0, 0, 256, 256);
    ctx.fillStyle = stripeRgba;
    for (let i = 0; i < 256; i += 4) {
      ctx.fillRect(0, i, 256, 1);
      ctx.fillRect(i, 0, 1, 256);
    }
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(4, 3);
    return tex;
  }

  _makeArtTexture(variant = 0) {
    const c = document.createElement("canvas");
    c.width = 256;
    c.height = 320;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#f7f1e7";
    ctx.fillRect(0, 0, 256, 320);
    if (variant === 0) {
      // 暖阳山丘极简插画
      const g = ctx.createLinearGradient(0, 0, 0, 240);
      g.addColorStop(0, "#f9ead7");
      g.addColorStop(1, "#f4d2b4");
      ctx.fillStyle = g;
      ctx.fillRect(20, 20, 216, 280);
      ctx.fillStyle = "#e08764";
      ctx.beginPath();
      ctx.arc(146, 118, 42, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#c99672";
      ctx.beginPath();
      ctx.moveTo(20, 250);
      ctx.quadraticCurveTo(95, 165, 175, 225);
      ctx.quadraticCurveTo(210, 205, 236, 240);
      ctx.lineTo(236, 300);
      ctx.lineTo(20, 300);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = "#7f9684";
      ctx.beginPath();
      ctx.moveTo(20, 275);
      ctx.quadraticCurveTo(130, 215, 236, 270);
      ctx.lineTo(236, 300);
      ctx.lineTo(20, 300);
      ctx.closePath();
      ctx.fill();
    } else {
      // 莫兰迪植物枝叶挂画
      ctx.fillStyle = "#f2ece2";
      ctx.fillRect(20, 20, 216, 280);
      ctx.fillStyle = "#e5ccb3";
      ctx.beginPath();
      ctx.arc(118, 178, 66, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "#5f7a67";
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.moveTo(126, 270);
      ctx.quadraticCurveTo(116, 175, 146, 74);
      ctx.stroke();
      const leaves = [
        [124, 215, -0.6], [134, 190, 0.5], [122, 160, -0.55],
        [139, 138, 0.52], [132, 108, -0.45], [146, 86, 0.35],
      ];
      ctx.fillStyle = "#6c8b74";
      for (const [lx, ly, ang] of leaves) {
        ctx.save();
        ctx.translate(lx, ly);
        ctx.rotate(ang);
        ctx.beginPath();
        ctx.ellipse(16, 0, 20, 9, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    }
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  _makeWindowSkyTexture(evening = false) {
    const c = document.createElement("canvas");
    c.width = 512;
    c.height = 512;
    const ctx = c.getContext("2d");
    const grad = ctx.createLinearGradient(0, 0, 0, 512);
    if (evening) {
      grad.addColorStop(0, "#313b66");
      grad.addColorStop(0.35, "#875a7d");
      grad.addColorStop(0.68, "#e68e67");
      grad.addColorStop(1, "#ffd08a");
    } else {
      grad.addColorStop(0, "#8cc8f5");
      grad.addColorStop(0.45, "#c5e6fc");
      grad.addColorStop(0.80, "#fff2db");
      grad.addColorStop(1, "#ffe9c6");
    }
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 512, 512);

    // 太阳光晕
    const sunY = evening ? 345 : 175;
    const sunX = evening ? 290 : 325;
    const sg = ctx.createRadialGradient(sunX, sunY, 12, sunX, sunY, 180);
    sg.addColorStop(0, evening ? "rgba(255,220,145,0.95)" : "rgba(255,252,238,0.95)");
    sg.addColorStop(0.45, evening ? "rgba(255,168,105,0.38)" : "rgba(255,244,210,0.32)");
    sg.addColorStop(1, "rgba(255,240,210,0)");
    ctx.fillStyle = sg;
    ctx.fillRect(0, 0, 512, 512);

    // 轻云朵
    ctx.fillStyle = evening ? "rgba(255,204,170,0.30)" : "rgba(255,255,255,0.58)";
    const clouds = [[110, 145, 76, 22], [160, 136, 56, 20], [370, 215, 68, 18], [210, 240, 82, 20]];
    for (const [cx, cy, rx, ry] of clouds) {
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      ctx.fill();
    }

    // 远景树冠剪影（营造居家高层/花园洋房窗景）
    ctx.fillStyle = evening ? "rgba(44,42,68,0.58)" : "rgba(116,158,118,0.45)";
    for (let x = -20; x < 540; x += 58) {
      const r = 42 + ((x * 19) % 28);
      ctx.beginPath();
      ctx.arc(x, 478, r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = evening ? "rgba(32,31,52,0.72)" : "rgba(92,135,98,0.55)";
    for (let x = 10; x < 530; x += 68) {
      const r = 34 + ((x * 13) % 22);
      ctx.beginPath();
      ctx.arc(x, 496, r, 0, Math.PI * 2);
      ctx.fill();
    }

    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  _makeStudioBgTexture() {
    const bgCanvas = document.createElement("canvas");
    bgCanvas.width = 512;
    bgCanvas.height = 512;
    const ctx = bgCanvas.getContext("2d");
    const grad = ctx.createRadialGradient(256, 185, 30, 256, 256, 360);
    grad.addColorStop(0, "#243656");
    grad.addColorStop(0.5, "#141d30");
    grad.addColorStop(1, "#090d16");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 512, 512);
    const bgTex = new THREE.CanvasTexture(bgCanvas);
    bgTex.colorSpace = THREE.SRGBColorSpace;
    return bgTex;
  }

  _buildLivingRoomEnvironment() {
    const room = new THREE.Group();
    room.name = "CozyLivingRoom";

    const woodTex = this._makeWoodTexture();
    const rugTex = this._makeRugTexture();
    const sofaFabricTex = this._makeFabricTexture("#e8dfd4", "rgba(145,126,108,0.12)");

    const woodMat = new THREE.MeshStandardMaterial({ map: woodTex, roughness: 0.68, metalness: 0.04 });
    const oakMat = new THREE.MeshStandardMaterial({ color: 0xb9895b, roughness: 0.62, metalness: 0.05 });
    const darkOakMat = new THREE.MeshStandardMaterial({ color: 0x8b613c, roughness: 0.66, metalness: 0.05 });
    const wallMat = new THREE.MeshStandardMaterial({ color: 0xf3eadf, roughness: 0.92, metalness: 0.0 });
    const sideWallMat = new THREE.MeshStandardMaterial({ color: 0xebe0d2, roughness: 0.93, metalness: 0.0 });
    const ceilingMat = new THREE.MeshStandardMaterial({ color: 0xfaf5ee, roughness: 0.95, metalness: 0.0 });
    const trimWhiteMat = new THREE.MeshStandardMaterial({ color: 0xfbf7f1, roughness: 0.72, metalness: 0.02 });
    const brassMat = new THREE.MeshStandardMaterial({ color: 0xd6b06b, roughness: 0.32, metalness: 0.72 });

    this._sceneRefs.wallMat = wallMat;
    this._sceneRefs.sideWallMat = sideWallMat;

    // 1. 暖木实木地板
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(14, 12), woodMat);
    floor.rotation.x = -Math.PI / 2;
    floor.position.set(0, 0, -0.4);
    room.add(floor);

    // 2. 米白北欧针织大地毯（宽敞覆盖 1~8 位同台角色）
    const rug = new THREE.Mesh(
      new THREE.BoxGeometry(5.6, 0.016, 3.2),
      new THREE.MeshStandardMaterial({ map: rugTex, roughness: 0.96, metalness: 0.0 })
    );
    rug.position.set(0, 0.008, -0.35);
    room.add(rug);

    // 3. 奶油白墙面 + 天花板 + 原木踢脚线
    const backWall = new THREE.Mesh(new THREE.PlaneGeometry(13, 4.4), wallMat);
    backWall.position.set(0, 2.2, -3.2);
    room.add(backWall);

    const leftWall = new THREE.Mesh(new THREE.PlaneGeometry(11, 4.4), sideWallMat);
    leftWall.rotation.y = Math.PI / 2;
    leftWall.position.set(-5.3, 2.2, 1.5);
    room.add(leftWall);

    const rightWall = new THREE.Mesh(new THREE.PlaneGeometry(11, 4.4), sideWallMat);
    rightWall.rotation.y = -Math.PI / 2;
    rightWall.position.set(5.3, 2.2, 1.5);
    room.add(rightWall);

    const ceiling = new THREE.Mesh(new THREE.PlaneGeometry(13, 11), ceilingMat);
    ceiling.rotation.x = Math.PI / 2;
    ceiling.position.set(0, 4.3, 1.5);
    room.add(ceiling);

    const backBaseboard = new THREE.Mesh(new THREE.BoxGeometry(11, 0.14, 0.04), trimWhiteMat);
    backBaseboard.position.set(0, 0.07, -3.18);
    room.add(backBaseboard);
    const leftBaseboard = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.14, 10), trimWhiteMat);
    leftBaseboard.position.set(-5.28, 0.07, 1.5);
    room.add(leftBaseboard);
    const rightBaseboard = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.14, 10), trimWhiteMat);
    rightBaseboard.position.set(5.28, 0.07, 1.5);
    room.add(rightBaseboard);

    // 4. 左后方超大落地观景窗 + 暖阳天空 + 柔光薄纱窗帘
    const winGroup = new THREE.Group();
    winGroup.position.set(-2.35, 1.92, -3.14);

    this._sceneRefs.daySkyTex = this._makeWindowSkyTexture(false);
    this._sceneRefs.eveningSkyTex = this._makeWindowSkyTexture(true);
    const skyMat = new THREE.MeshBasicMaterial({ map: this._sceneRefs.daySkyTex });
    this._sceneRefs.windowSkyMat = skyMat;
    const skyPlane = new THREE.Mesh(new THREE.PlaneGeometry(2.22, 2.36), skyMat);
    skyPlane.position.z = 0.01;
    winGroup.add(skyPlane);

    // 窗框与窗格
    const topFrame = new THREE.Mesh(new THREE.BoxGeometry(2.38, 0.09, 0.09), trimWhiteMat);
    topFrame.position.set(0, 1.22, 0.04);
    winGroup.add(topFrame);
    const botSill = new THREE.Mesh(new THREE.BoxGeometry(2.48, 0.08, 0.16), oakMat);
    botSill.position.set(0, -1.22, 0.06);
    winGroup.add(botSill);
    for (const sx of [-1.15, 0, 1.15]) {
      const mullionV = new THREE.Mesh(new THREE.BoxGeometry(sx === 0 ? 0.055 : 0.085, 2.44, 0.08), trimWhiteMat);
      mullionV.position.set(sx, 0, 0.04);
      winGroup.add(mullionV);
    }
    const mullionH = new THREE.Mesh(new THREE.BoxGeometry(2.26, 0.045, 0.07), trimWhiteMat);
    mullionH.position.set(0, 0.34, 0.04);
    winGroup.add(mullionH);

    // 窗帘杆与左右轻柔褶皱白纱帘
    const rod = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.02, 3.05, 14), brassMat);
    rod.rotation.z = Math.PI / 2;
    rod.position.set(0, 1.38, 0.14);
    winGroup.add(rod);

    const curtainMat = new THREE.MeshStandardMaterial({
      color: 0xfaf5ec,
      roughness: 0.94,
      transparent: true,
      opacity: 0.90,
    });
    for (const side of [-1, 1]) {
      for (let f = 0; f < 3; f++) {
        const fold = new THREE.Mesh(new THREE.CylinderGeometry(0.085, 0.105, 3.22, 12), curtainMat);
        fold.position.set(side * (1.06 + f * 0.115), -0.22, 0.15 + (f % 2) * 0.025);
        fold.scale.set(1.0, 1.0, 0.55);
        winGroup.add(fold);
      }
    }
    room.add(winGroup);

    // 5. 居中大布艺沙发（在人物后方 z = -2.18，绝不遮挡/穿模）
    const sofa = new THREE.Group();
    sofa.position.set(0.28, 0, -2.18);
    const sofaMat = new THREE.MeshStandardMaterial({ map: sofaFabricTex, roughness: 0.92, metalness: 0.0 });
    const sofaDarkMat = new THREE.MeshStandardMaterial({ color: 0xd9cec1, roughness: 0.94 });

    // 实木沙发脚
    for (const lx of [-1.28, 1.28]) {
      for (const lz of [-0.36, 0.36]) {
        const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.026, 0.018, 0.15, 10), darkOakMat);
        leg.position.set(lx, 0.075, lz);
        sofa.add(leg);
      }
    }
    // 底座框架
    const sofaBase = new THREE.Mesh(new THREE.BoxGeometry(2.86, 0.16, 0.92), sofaDarkMat);
    sofaBase.position.set(0, 0.22, 0);
    sofa.add(sofaBase);
    // 三个厚实坐垫
    for (let i = -1; i <= 1; i++) {
      const seat = new THREE.Mesh(new THREE.BoxGeometry(0.84, 0.16, 0.84), sofaMat);
      seat.position.set(i * 0.87, 0.38, 0.03);
      sofa.add(seat);
    }
    // 靠背与三个蓬松靠垫
    const sofaBack = new THREE.Mesh(new THREE.BoxGeometry(2.86, 0.58, 0.18), sofaDarkMat);
    sofaBack.position.set(0, 0.59, -0.37);
    sofa.add(sofaBack);
    for (let i = -1; i <= 1; i++) {
      const bc = new THREE.Mesh(new THREE.BoxGeometry(0.83, 0.44, 0.17), sofaMat);
      bc.position.set(i * 0.87, 0.67, -0.22);
      bc.rotation.x = -0.11;
      sofa.add(bc);
    }
    // 左右厚扶手
    for (const sx of [-1.35, 1.35]) {
      const arm = new THREE.Mesh(new THREE.BoxGeometry(0.20, 0.44, 0.92), sofaMat);
      arm.position.set(sx, 0.48, 0);
      sofa.add(arm);
    }
    // 彩色莫兰迪抱枕
    const pillows = [
      { x: -1.04, y: 0.62, z: -0.05, rz: 0.16, ry: 0.26, color: 0x859f8c },
      { x: -0.72, y: 0.60, z: -0.06, rz: -0.08, ry: 0.12, color: 0xd88a6c },
      { x:  0.76, y: 0.60, z: -0.06, rz: 0.10, ry: -0.14, color: 0xe0ba6c },
      { x:  1.06, y: 0.62, z: -0.04, rz: -0.18, ry: -0.28, color: 0x8aa4bc },
    ];
    for (const p of pillows) {
      const pm = new THREE.Mesh(
        new THREE.BoxGeometry(0.36, 0.34, 0.13),
        new THREE.MeshStandardMaterial({ color: p.color, roughness: 0.92 })
      );
      pm.position.set(p.x, p.y, p.z);
      pm.rotation.set(-0.15, p.ry, p.rz);
      sofa.add(pm);
    }
    // 搭在右扶手上的针织盖毯
    const blanketMat = new THREE.MeshStandardMaterial({ color: 0xc97b5d, roughness: 0.96 });
    const blanketTop = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.05, 0.62), blanketMat);
    blanketTop.position.set(1.35, 0.72, 0.04);
    sofa.add(blanketTop);
    const blanketDrop = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.42, 0.56), blanketMat);
    blanketDrop.position.set(1.46, 0.50, 0.04);
    sofa.add(blanketDrop);
    room.add(sofa);

    // 6. 北欧低矮原木茶几 + 茶杯 / 书本 / 香薰蜡烛（位于 z = -1.16，前缘 -0.92，给台前角色留足空间）
    const table = new THREE.Group();
    table.position.set(0.28, 0, -1.16);
    const tableTop = new THREE.Mesh(new THREE.BoxGeometry(1.26, 0.045, 0.48), oakMat);
    tableTop.position.set(0, 0.34, 0);
    table.add(tableTop);
    for (const lx of [-0.52, 0.52]) {
      for (const lz of [-0.17, 0.17]) {
        const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.014, 0.33, 10), darkOakMat);
        leg.position.set(lx, 0.165, lz);
        leg.rotation.z = lx < 0 ? 0.08 : -0.08;
        table.add(leg);
      }
    }
    // 茶杯组
    const mug1 = new THREE.Mesh(
      new THREE.CylinderGeometry(0.042, 0.036, 0.085, 16),
      new THREE.MeshStandardMaterial({ color: 0xf7f2ea, roughness: 0.35 })
    );
    mug1.position.set(-0.34, 0.405, 0.04);
    table.add(mug1);
    const mug2 = new THREE.Mesh(
      new THREE.CylinderGeometry(0.040, 0.035, 0.082, 16),
      new THREE.MeshStandardMaterial({ color: 0x8ea695, roughness: 0.38 })
    );
    mug2.position.set(-0.20, 0.403, -0.05);
    table.add(mug2);
    // 精装画册两本
    const book1 = new THREE.Mesh(
      new THREE.BoxGeometry(0.26, 0.028, 0.19),
      new THREE.MeshStandardMaterial({ color: 0xd8c8b4, roughness: 0.8 })
    );
    book1.position.set(0.24, 0.376, 0.02);
    book1.rotation.y = 0.14;
    table.add(book1);
    const book2 = new THREE.Mesh(
      new THREE.BoxGeometry(0.22, 0.024, 0.16),
      new THREE.MeshStandardMaterial({ color: 0x6f889e, roughness: 0.78 })
    );
    book2.position.set(0.23, 0.402, 0.01);
    book2.rotation.y = -0.09;
    table.add(book2);
    // 暖光香薰蜡烛
    const candleJar = new THREE.Mesh(
      new THREE.CylinderGeometry(0.038, 0.036, 0.075, 14),
      new THREE.MeshStandardMaterial({ color: 0xedd7bc, roughness: 0.4, transparent: true, opacity: 0.88 })
    );
    candleJar.position.set(0.01, 0.40, -0.06);
    table.add(candleJar);
    const flameMat = new THREE.MeshBasicMaterial({ color: 0xffcf6e });
    const flame = new THREE.Mesh(new THREE.SphereGeometry(0.015, 10, 10), flameMat);
    flame.scale.set(0.8, 1.6, 0.8);
    flame.position.set(0.01, 0.455, -0.06);
    this._sceneRefs.candleFlame = flame;
    table.add(flame);
    room.add(table);

    // 7. 沙发上方两幅温馨北欧挂画
    for (let i = 0; i < 2; i++) {
      const artGroup = new THREE.Group();
      artGroup.position.set(-0.18 + i * 0.92, 2.02, -3.15);
      const frame = new THREE.Mesh(new THREE.BoxGeometry(0.74, 0.92, 0.035), oakMat);
      artGroup.add(frame);
      const canvas = new THREE.Mesh(
        new THREE.PlaneGeometry(0.66, 0.84),
        new THREE.MeshStandardMaterial({ map: this._makeArtTexture(i), roughness: 0.85 })
      );
      canvas.position.z = 0.02;
      artGroup.add(canvas);
      room.add(artGroup);
    }

    // 8. 沙发右侧温馨黄铜百褶落地灯 + 真实暖光源
    const lamp = new THREE.Group();
    lamp.position.set(2.14, 0, -2.26);
    const lampBase = new THREE.Mesh(new THREE.CylinderGeometry(0.19, 0.21, 0.035, 22), brassMat);
    lampBase.position.y = 0.018;
    lamp.add(lampBase);
    const lampPole = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.018, 1.56, 12), brassMat);
    lampPole.position.y = 0.80;
    lamp.add(lampPole);
    const lampShadeMat = new THREE.MeshStandardMaterial({
      color: 0xfbf0dc,
      emissive: 0xffcc88,
      emissiveIntensity: 0.45,
      roughness: 0.88,
      side: THREE.DoubleSide,
    });
    this._sceneRefs.lampShadeMat = lampShadeMat;
    const lampShade = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.26, 0.34, 24, 1, true), lampShadeMat);
    lampShade.position.y = 1.62;
    lamp.add(lampShade);
    const lampBulb = new THREE.Mesh(
      new THREE.SphereGeometry(0.055, 14, 14),
      new THREE.MeshBasicMaterial({ color: 0xffe4b5 })
    );
    lampBulb.position.y = 1.56;
    lamp.add(lampBulb);
    const lampLight = new THREE.PointLight(0xffcb88, 1.15, 7.5, 1.6);
    lampLight.position.set(2.14, 1.56, -2.18);
    this._sceneRefs.lampLight = lampLight;
    room.add(lamp);
    room.add(lampLight);

    // 9. 右后方原木书架 + 书籍与小摆件
    const shelf = new THREE.Group();
    shelf.position.set(3.22, 0, -2.74);
    shelf.rotation.y = -0.22;
    const shelfBack = new THREE.Mesh(new THREE.BoxGeometry(1.12, 1.98, 0.03), darkOakMat);
    shelfBack.position.set(0, 0.99, -0.17);
    shelf.add(shelfBack);
    for (const sx of [-0.55, 0.55]) {
      const sidePanel = new THREE.Mesh(new THREE.BoxGeometry(0.04, 2.0, 0.36), oakMat);
      sidePanel.position.set(sx, 1.0, 0);
      shelf.add(sidePanel);
    }
    const shelfYs = [0.10, 0.56, 1.02, 1.48, 1.96];
    for (const sy of shelfYs) {
      const board = new THREE.Mesh(new THREE.BoxGeometry(1.12, 0.035, 0.36), oakMat);
      board.position.set(0, sy, 0);
      shelf.add(board);
    }
    const bookColors = [0xd4846a, 0x7e9b89, 0x6f89a2, 0xe2bc70, 0xebe1d3, 0xb87a6a, 0x9382a6];
    for (let row = 0; row < 3; row++) {
      let bx = -0.44;
      const baseY = shelfYs[row + 1] + 0.018;
      for (let b = 0; b < 7; b++) {
        const bw = 0.042 + ((row * 3 + b) % 3) * 0.014;
        const bh = 0.22 + ((row + b * 2) % 4) * 0.04;
        if (bx + bw > 0.42) break;
        const bk = new THREE.Mesh(
          new THREE.BoxGeometry(bw, bh, 0.21),
          new THREE.MeshStandardMaterial({ color: bookColors[(row * 3 + b) % bookColors.length], roughness: 0.78 })
        );
        bk.position.set(bx + bw / 2, baseY + bh / 2, 0.02);
        shelf.add(bk);
        bx += bw + 0.012;
      }
    }
    // 书架顶层陶瓷花瓶
    const vase = new THREE.Mesh(
      new THREE.CylinderGeometry(0.055, 0.095, 0.28, 18),
      new THREE.MeshStandardMaterial({ color: 0xf4ece0, roughness: 0.42 })
    );
    vase.position.set(-0.22, 1.48 + 0.16, 0.02);
    shelf.add(vase);
    room.add(shelf);

    // 10. 室内绿植盆栽（窗边琴叶榕/龟背竹 + 右侧点缀绿植）
    const makePlant = (scale = 1.0, potColor = 0xc59a6f) => {
      const pg = new THREE.Group();
      const pot = new THREE.Mesh(
        new THREE.CylinderGeometry(0.22 * scale, 0.17 * scale, 0.36 * scale, 18),
        new THREE.MeshStandardMaterial({ color: potColor, roughness: 0.85 })
      );
      pot.position.y = 0.18 * scale;
      pg.add(pot);
      const soil = new THREE.Mesh(
        new THREE.CylinderGeometry(0.20 * scale, 0.20 * scale, 0.04 * scale, 16),
        new THREE.MeshStandardMaterial({ color: 0x4c3b2e, roughness: 0.98 })
      );
      soil.position.y = 0.35 * scale;
      pg.add(soil);
      const stemMat = new THREE.MeshStandardMaterial({ color: 0x4b6e49, roughness: 0.8 });
      const leafColors = [0x4c7c4f, 0x5c8f5c, 0x3f6d45, 0x699c64];
      const leafCount = 11;
      for (let i = 0; i < leafCount; i++) {
        const ang = (i / leafCount) * Math.PI * 2 + (i % 2) * 0.28;
        const h = (0.52 + (i % 4) * 0.22) * scale;
        const rad = (0.14 + (i % 3) * 0.11) * scale;
        const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.008 * scale, 0.012 * scale, h, 6), stemMat);
        stem.position.set(Math.cos(ang) * rad * 0.45, 0.34 * scale + h * 0.46, Math.sin(ang) * rad * 0.45);
        stem.rotation.set(Math.sin(ang) * 0.26, 0, -Math.cos(ang) * 0.26);
        pg.add(stem);

        const leaf = new THREE.Mesh(
          new THREE.SphereGeometry(0.16 * scale, 10, 8),
          new THREE.MeshStandardMaterial({ color: leafColors[i % leafColors.length], roughness: 0.58 })
        );
        leaf.scale.set(1.35, 0.14, 0.92);
        leaf.position.set(Math.cos(ang) * rad, 0.34 * scale + h * 0.94, Math.sin(ang) * rad);
        leaf.rotation.set(0.32 * Math.sin(ang), -ang, -0.32 * Math.cos(ang));
        pg.add(leaf);
      }
      return pg;
    };

    const leftPlant = makePlant(1.08, 0xc99c6e);
    leftPlant.position.set(-2.72, 0, -2.12);
    room.add(leftPlant);

    const rightPlant = makePlant(0.76, 0xe8ded0);
    rightPlant.position.set(2.85, 0, -1.55);
    room.add(rightPlant);

    // 11. 群聊落座附加北欧单人休闲椅与脚凳（平时隐藏，4~8人群聊落座沙发时自动展现围坐茶几）
    const extraSeats = new THREE.Group();
    extraSeats.name = "GroupExtraSeats";
    extraSeats.visible = false;
    const makeAccentChair = (colorHex) => {
      const cg = new THREE.Group();
      const seatMat = new THREE.MeshStandardMaterial({ color: colorHex, roughness: 0.90 });
      for (const lx of [-0.26, 0.26]) {
        for (const lz of [-0.24, 0.24]) {
          const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.020, 0.015, 0.34, 10), darkOakMat);
          leg.position.set(lx, 0.17, lz);
          cg.add(leg);
        }
      }
      const cushion = new THREE.Mesh(new THREE.BoxGeometry(0.64, 0.12, 0.60), seatMat);
      cushion.position.set(0, 0.40, 0.02);
      cg.add(cushion);
      const back = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.44, 0.11), seatMat);
      back.position.set(0, 0.64, -0.24);
      back.rotation.x = -0.10;
      cg.add(back);
      for (const sx of [-0.30, 0.30]) {
        const arm = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.24, 0.56), seatMat);
        arm.position.set(sx, 0.52, 0.0);
        cg.add(arm);
      }
      return cg;
    };
    const extraChairSpecs = [
      { x: -1.68, z: -1.48, rotY:  0.54, color: 0xcfd8cf },
      { x:  2.06, z: -1.32, rotY: -0.58, color: 0xdecbb8 },
      { x: -1.92, z: -0.42, rotY:  0.82, color: 0xd8d0e0 },
      { x:  2.14, z: -0.32, rotY: -0.82, color: 0xc8d8e4 },
      { x: -0.82, z: -0.22, rotY:  0.34, color: 0xe2d5c4 },
    ];
    this._extraChairNodes = [];
    for (const sp of extraChairSpecs) {
      const ch = makeAccentChair(sp.color);
      ch.position.set(sp.x, 0, sp.z);
      ch.rotation.y = sp.rotY;
      ch.visible = false;
      extraSeats.add(ch);
      this._extraChairNodes.push(ch);
    }
    this._sceneRefs.extraSeatsGroup = extraSeats;
    room.add(extraSeats);

    return room;
  }

  setScenePreset(preset = "living_day") {
    const valid = ["living_day", "living_evening", "studio"];
    const next = valid.includes(preset) ? preset : "living_day";
    this.scenePreset = next;

    const isLiving = next !== "studio";
    const isEvening = next === "living_evening";

    if (this.livingRoomGroup) this.livingRoomGroup.visible = isLiving;
    if (this.groupStageFloor) this.groupStageFloor.visible = (!isLiving) && this.groupMode;
    if (this._sceneRefs.studioChair) {
      this._sceneRefs.studioChair.visible = (!isLiving) && this.isSeatedMode && !this.groupMode;
    }
    if (this._sceneRefs.extraSeatsGroup) {
      this._sceneRefs.extraSeatsGroup.visible = isLiving && this.isSeatedMode && this.groupMode && this.actors.size > 3;
    }

    if (isLiving) {
      this.scene.background = new THREE.Color(isEvening ? 0x26212c : 0xece3d7);
      this.scene.fog = new THREE.Fog(isEvening ? 0x2d2430 : 0xefe7dc, 8.8, 19.0);
      if (this._sceneRefs.windowSkyMat) {
        this._sceneRefs.windowSkyMat.map = isEvening ? this._sceneRefs.eveningSkyTex : this._sceneRefs.daySkyTex;
        this._sceneRefs.windowSkyMat.needsUpdate = true;
      }
      if (this._sceneRefs.wallMat) this._sceneRefs.wallMat.color.setHex(isEvening ? 0xd9c7b8 : 0xf3eadf);
      if (this._sceneRefs.sideWallMat) this._sceneRefs.sideWallMat.color.setHex(isEvening ? 0xcab6a7 : 0xebe0d2);
      if (this._sceneRefs.lampShadeMat) {
        this._sceneRefs.lampShadeMat.emissiveIntensity = isEvening ? 1.05 : 0.42;
      }
      if (this._sceneRefs.lampLight) {
        this._sceneRefs.lampLight.intensity = isEvening ? 2.65 : 1.05;
        this._sceneRefs.lampLight.color.setHex(isEvening ? 0xffb766 : 0xffd194);
      }

      if (this._sceneRefs.hemiLight) {
        this._sceneRefs.hemiLight.color.setHex(isEvening ? 0xe5d4ea : 0xfffaf2);
        this._sceneRefs.hemiLight.groundColor.setHex(isEvening ? 0x5c4434 : 0x9c8269);
        this._sceneRefs.hemiLight.intensity = isEvening ? 0.96 : 1.24;
      }
      if (this._sceneRefs.keyLight) {
        this._sceneRefs.keyLight.color.setHex(isEvening ? 0xffe4c7 : 0xfff8f0);
        this._sceneRefs.keyLight.intensity = isEvening ? 1.28 : 1.38;
        this._sceneRefs.keyLight.position.set(-1.6, 2.4, 2.4);
      }
      if (this._sceneRefs.rimLight) {
        this._sceneRefs.rimLight.color.setHex(isEvening ? 0xffc688 : 0xfff1dc);
        this._sceneRefs.rimLight.intensity = isEvening ? 0.78 : 0.56;
      }
      if (this._sceneRefs.fillLight) {
        this._sceneRefs.fillLight.color.setHex(isEvening ? 0xffc996 : 0xffe9d0);
        this._sceneRefs.fillLight.intensity = isEvening ? 0.48 : 0.44;
      }
      if (this.bokehPoints) {
        this.bokehPoints.material.color.setHex(isEvening ? 0xffcf88 : 0xfff2cf);
        this.bokehPoints.material.opacity = isEvening ? 0.34 : 0.28;
        this.bokehPoints.material.size = 0.022;
      }
      if (this.renderer) {
        this.renderer.toneMappingExposure = isEvening ? 1.02 : 1.04;
      }
    } else {
      this.scene.background = this._sceneRefs.studioBgTex || new THREE.Color(0x0d1424);
      this.scene.fog = null;
      if (this._sceneRefs.hemiLight) {
        this._sceneRefs.hemiLight.color.setHex(0xeef4ff);
        this._sceneRefs.hemiLight.groundColor.setHex(0x1e293b);
        this._sceneRefs.hemiLight.intensity = 1.12;
      }
      if (this._sceneRefs.keyLight) {
        this._sceneRefs.keyLight.color.setHex(0xfff5ea);
        this._sceneRefs.keyLight.intensity = 1.48;
        this._sceneRefs.keyLight.position.set(1.2, 2.3, 2.5);
      }
      if (this._sceneRefs.rimLight) {
        this._sceneRefs.rimLight.color.setHex(0x93c5fd);
        this._sceneRefs.rimLight.intensity = 0.90;
      }
      if (this._sceneRefs.fillLight) {
        this._sceneRefs.fillLight.color.setHex(0xfde68a);
        this._sceneRefs.fillLight.intensity = 0.38;
      }
      if (this.bokehPoints) {
        this.bokehPoints.material.color.setHex(0x93c5fd);
        this.bokehPoints.material.opacity = 0.45;
        this.bokehPoints.material.size = 0.028;
      }
      if (this.renderer) {
        this.renderer.toneMappingExposure = 1.07;
      }
    }
  }

  _initScene() {
    const w = this.container.clientWidth || 800;
    const h = this.container.clientHeight || 450;

    this.scene = new THREE.Scene();
    this._sceneRefs.studioBgTex = this._makeStudioBgTexture();

    this.camera = new THREE.PerspectiveCamera(27, w / h, 0.1, 35);
    this.camera.position.copy(this.defaultCamPos);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: "high-performance" });
    this.renderer.setSize(w, h);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.04;
    this.container.innerHTML = "";
    this.container.appendChild(this.renderer.domElement);

    const hemi = new THREE.HemisphereLight(0xfffaf2, 0x9c8269, 1.24);
    hemi.position.set(0, 3.6, 0);
    this.scene.add(hemi);
    this._sceneRefs.hemiLight = hemi;

    const keyLight = new THREE.DirectionalLight(0xfff8f0, 1.38);
    keyLight.position.set(-1.6, 2.4, 2.4);
    this.scene.add(keyLight);
    this._sceneRefs.keyLight = keyLight;

    const rimLight = new THREE.DirectionalLight(0xfff1dc, 0.56);
    rimLight.position.set(1.8, 2.0, -1.6);
    this.scene.add(rimLight);
    this._sceneRefs.rimLight = rimLight;

    const fillLight = new THREE.DirectionalLight(0xffe9d0, 0.44);
    fillLight.position.set(1.6, 1.3, 1.8);
    this.scene.add(fillLight);
    this._sceneRefs.fillLight = fillLight;

    // 温馨居家客厅 3D 场景
    this.livingRoomGroup = this._buildLivingRoomEnvironment();
    this.scene.add(this.livingRoomGroup);

    // 演播厅模式群聊舞台地面柔和圆台（仅极简演播厅+群聊模式显示）
    const floorGeo = new THREE.CircleGeometry(2.8, 48);
    const floorMat = new THREE.MeshBasicMaterial({
      color: 0x1e293b,
      transparent: true,
      opacity: 0.28,
      depthWrite: false,
    });
    this.groupStageFloor = new THREE.Mesh(floorGeo, floorMat);
    this.groupStageFloor.rotation.x = -Math.PI / 2;
    this.groupStageFloor.position.set(0, 0.005, 0);
    this.groupStageFloor.visible = false;
    this.scene.add(this.groupStageFloor);

    const starGeo = new THREE.BufferGeometry();
    const count = 48;
    const pos = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      pos[i * 3] = (Math.random() - 0.5) * 6.4;
      pos[i * 3 + 1] = 0.55 + Math.random() * 2.5;
      pos[i * 3 + 2] = -2.4 + Math.random() * 2.8;
    }
    starGeo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    const starMat = new THREE.PointsMaterial({ color: 0xfff2cf, size: 0.022, transparent: true, opacity: 0.28 });
    this.bokehPoints = new THREE.Points(starGeo, starMat);
    this.scene.add(this.bokehPoints);

    this.setScenePreset(this.scenePreset);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.07;
    this.controls.rotateSpeed = 0.78;
    this.controls.enablePan = true;
    this.controls.minDistance = 0.7;
    this.controls.maxDistance = 8.5;
    this.controls.minPolarAngle = Math.PI * 0.24;
    this.controls.maxPolarAngle = Math.PI * 0.62;
    this.controls.target.copy(this.defaultTarget);
    this.controls.update();

    this.loader = new GLTFLoader();
    this.loader.register((parser) => new VRMLoaderPlugin(parser));

    // 标准 VRM 动画 (.vrma) + Mixamo (.fbx) 加载器
    this.vrmaLoader = new GLTFLoader();
    this.vrmaLoader.register((parser) => new VRMAnimationLoaderPlugin(parser));
    this.fbxLoader = new FBXLoader();

    // 演播厅模式专用极简座椅（仅在演播厅模式下落座时显示）
    const studioChair = new THREE.Group();
    const scSeatMat = new THREE.MeshStandardMaterial({ color: 0x2a3750, roughness: 0.65, metalness: 0.15 });
    const scLegMat = new THREE.MeshStandardMaterial({ color: 0x64748b, roughness: 0.35, metalness: 0.65 });
    const scTop = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.26, 0.08, 28), scSeatMat);
    scTop.position.set(0, 0.42, 0);
    studioChair.add(scTop);
    const scPole = new THREE.Mesh(new THREE.CylinderGeometry(0.032, 0.036, 0.40, 16), scLegMat);
    scPole.position.set(0, 0.20, 0);
    studioChair.add(scPole);
    const scBase = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.24, 0.03, 24), scLegMat);
    scBase.position.set(0, 0.015, 0);
    studioChair.add(scBase);
    studioChair.visible = false;
    this._sceneRefs.studioChair = studioChair;
    this.scene.add(studioChair);
  }

  _bindEvents() {
    this._onResize = () => {
      if (!this.container) return;
      const w = this.container.clientWidth;
      const h = this.container.clientHeight;
      if (w > 0 && h > 0) {
        const prevAspect = this.camera.aspect || 1;
        const nextAspect = w / h;
        this.camera.aspect = nextAspect;
        this.camera.updateProjectionMatrix();
        this.renderer.setSize(w, h);
        if (this.actors.size > 0 && ((prevAspect < 1) !== (nextAspect < 1) || Math.abs(prevAspect - nextAspect) > 0.25)) {
          this._autoFrameCamera();
        }
      }
    };
    window.addEventListener("resize", this._onResize);
    if (window.ResizeObserver) {
      this._ro = new ResizeObserver(() => this._onResize());
      this._ro.observe(this.container);
    }

    this.container.addEventListener("pointermove", (e) => {
      const rect = this.container.getBoundingClientRect();
      this.pointer.x = ((e.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
      this.pointer.y = -(((e.clientY - rect.top) / Math.max(1, rect.height)) * 2 - 1);
    });
    this.container.addEventListener("pointerleave", () => {
      this.pointer.x = 0;
      this.pointer.y = 0;
    });
    this.container.addEventListener("pointerdown", (e) => {
      this._pointerDownPos = { x: e.clientX, y: e.clientY };
    });
    this.container.addEventListener("pointerup", (e) => {
      if (!this.groupMode || !this.onActorClick || !this._pointerDownPos) return;
      const dist = Math.hypot(e.clientX - this._pointerDownPos.x, e.clientY - this._pointerDownPos.y);
      this._pointerDownPos = null;
      const tapThreshold = e.pointerType === "touch" ? 14 : 6;
      if (dist > tapThreshold) return;
      const rect = this.container.getBoundingClientRect();
      this._clickNdc.x = ((e.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
      this._clickNdc.y = -(((e.clientY - rect.top) / Math.max(1, rect.height)) * 2 - 1);
      this._raycaster.setFromCamera(this._clickNdc, this.camera);
      const roots = [];
      for (const act of this.actors.values()) {
        if (act.vrm) roots.push(act.vrm.scene);
      }
      const hits = this._raycaster.intersectObjects(roots, true);
      if (hits.length > 0) {
        const hitActorId = hits[0].object?.userData?.actorId;
        if (hitActorId && this.actors.has(hitActorId)) {
          this.onActorClick(hitActorId);
        }
      }
    });
  }

  _loadVrmRaw(url, onProgress = null) {
    return new Promise((resolve, reject) => {
      this.loader.load(
        url,
        (gltf) => {
          const vrm = gltf.userData.vrm;
          if (!vrm) {
            reject(new Error("该文件不是有效的 VRM 模型"));
            return;
          }
          VRMUtils.removeUnnecessaryVertices(gltf.scene);
          VRMUtils.combineSkeletons(gltf.scene);
          VRMUtils.rotateVRM0(vrm);
          resolve(vrm);
        },
        (progress) => {
          if (onProgress && progress.total) {
            onProgress(Math.min(99, Math.round((progress.loaded / progress.total) * 100)));
          }
        },
        (err) => reject(err)
      );
    });
  }

  /** 单人模式加载 VRM（完全兼容原有 API） */
  async loadVRM(url) {
    this.groupMode = false;
    this.isSeatedMode = false;
    this.currentMotionMeta = null;
    this._camGlide = null;
    if (this._sceneRefs.extraSeatsGroup) this._sceneRefs.extraSeatsGroup.visible = false;
    if (this._sceneRefs.studioChair) this._sceneRefs.studioChair.visible = false;
    if (this.groupStageFloor) this.groupStageFloor.visible = false;
    // 清理多余的群聊角色，只保留 solo
    for (const [id, act] of Array.from(this.actors.entries())) {
      if (id !== this.singleActorId) {
        act.dispose(this.scene);
        this.actors.delete(id);
      }
    }

    this.onStatus("正在加载 3D 虚拟人像...");
    try {
      const vrm = await this._loadVrmRaw(url, (pct) => this.onStatus(`加载 3D 模型中 ${pct}%...`));
      let actor = this.actors.get(this.singleActorId);
      if (!actor) {
        actor = new AvatarActor(this.singleActorId, { name: "小汐", color: "#60a5fa", sourceUrl: url });
        this.actors.set(this.singleActorId, actor);
      } else {
        actor.sourceUrl = url;
      }
      actor.setPlacement(0, 0, 0, 0);
      actor.attachVRM(vrm, this.scene, false);

      this.activeSpeakerId = this.singleActorId;
      this.speakTargetId = "user";
      this._autoFrameCamera();
      actor.triggerGesture("wave", 2.0, this.elapsed);
      actor.setEmotion("relaxed", 3.0);

      const title = vrm.meta?.name || vrm.meta?.title || "3D 虚拟形象";
      this.onStatus(`3D 形象就绪 (${title})`);
      return vrm;
    } catch (err) {
      this.onStatus("3D 模型加载失败");
      throw err;
    }
  }

  /**
   * 群聊模式批量加载并摆放 2~8 位 3D 角色到居家客厅/半圆弧舞台
   * entries: [{ id, name, role, color, blobUrl, sourceUrl }]
   */
  async loadGroupAvatars(entries, onProgress = () => {}) {
    this.groupMode = true;
    this.isSeatedMode = false;
    this.currentMotionMeta = null;
    this._camGlide = null;
    if (this._sceneRefs.extraSeatsGroup) this._sceneRefs.extraSeatsGroup.visible = false;
    if (this._sceneRefs.studioChair) this._sceneRefs.studioChair.visible = false;
    if (this.groupStageFloor) this.groupStageFloor.visible = (this.scenePreset === "studio");

    const wantedIds = new Set(entries.map((e) => e.id));
    // 移除不在本群中的旧角色（包括 solo）
    for (const [id, act] of Array.from(this.actors.entries())) {
      if (!wantedIds.has(id)) {
        act.dispose(this.scene);
        this.actors.delete(id);
      }
    }

    for (let i = 0; i < entries.length; i++) {
      const ent = entries[i];
      let actor = this.actors.get(ent.id);
      const needsLoad = !actor || !actor.vrm || actor.sourceUrl !== ent.sourceUrl;
      if (!actor) {
        actor = new AvatarActor(ent.id, {
          name: ent.name,
          role: ent.role,
          color: ent.color,
          sourceUrl: ent.sourceUrl,
        });
        this.actors.set(ent.id, actor);
      } else {
        actor.name = ent.name;
        actor.role = ent.role;
        actor.color = ent.color;
      }

      if (needsLoad) {
        onProgress(i + 1, entries.length, ent.name);
        this.onStatus(`群舞台加载中 (${i + 1}/${entries.length}): ${ent.name}...`);
        const vrm = await this._loadVrmRaw(ent.blobUrl);
        actor.sourceUrl = ent.sourceUrl;
        actor.attachVRM(vrm, this.scene, true);
      } else {
        actor.setRingVisible(true, this.scene);
      }
    }

    // 保持按 entries 顺序排列
    const ordered = new Map();
    for (const ent of entries) {
      const a = this.actors.get(ent.id);
      if (a) ordered.set(ent.id, a);
    }
    this.actors = ordered;

    this._layoutGroupActors();
    this._autoFrameCamera();
    this.activeSpeakerId = null;
    this.speakTargetId = "user";

    // 入场打招呼错开 0.25s 更有群聊活人感
    let idx = 0;
    for (const act of this.actors.values()) {
      const delay = idx * 180;
      const gest = idx === 0 ? "wave" : (idx === 1 ? "nod_agree" : "explain_open");
      setTimeout(() => {
        act.triggerGesture(gest, 2.0, this.elapsed);
        act.setEmotion(idx === 1 ? "relaxed" : "happy", 2.5);
      }, delay);
      idx++;
    }

    this.onStatus(`3D 群聊舞台就绪 (${this.actors.size} 人同台)`);
  }

  _layoutGroupActors() {
    const list = Array.from(this.actors.values());
    const n = list.length;
    if (n === 0) return;
    if (n === 1) {
      list[0].setPlacement(0, 0, 0, 0);
      return;
    }

    // 半圆弧 / 双排错落优雅站位（2~8 人）：适配居家客厅地毯与茶几前缘空间，彼此不遮挡且自然对视
    const layouts = {
      2: [
        { x: -0.56, z: 0.06, rotY: 0.20 },
        { x:  0.56, z: 0.06, rotY: -0.20 },
      ],
      3: [
        { x: -0.86, z: 0.14, rotY: 0.26 },
        { x:  0.00, z: -0.06, rotY: 0.00 },
        { x:  0.86, z: 0.14, rotY: -0.26 },
      ],
      4: [
        { x: -1.24, z: 0.24, rotY: 0.34 },
        { x: -0.42, z: -0.04, rotY: 0.11 },
        { x:  0.42, z: -0.04, rotY: -0.11 },
        { x:  1.24, z: 0.24, rotY: -0.34 },
      ],
      5: [
        { x: -1.56, z: 0.34, rotY: 0.36 },
        { x: -0.78, z: 0.04, rotY: 0.18 },
        { x:  0.00, z: -0.10, rotY: 0.00 },
        { x:  0.78, z: 0.04, rotY: -0.18 },
        { x:  1.56, z: 0.34, rotY: -0.36 },
      ],
      6: [
        { x: -1.82, z: 0.38, rotY: 0.40 },
        { x: -1.10, z: -0.08, rotY: 0.24 },
        { x: -0.38, z: -0.30, rotY: 0.09 },
        { x:  0.38, z: -0.30, rotY: -0.09 },
        { x:  1.10, z: -0.08, rotY: -0.24 },
        { x:  1.82, z: 0.38, rotY: -0.40 },
      ],
      7: [
        { x: -2.02, z: 0.44, rotY: 0.42 },
        { x: -1.36, z: -0.16, rotY: 0.28 },
        { x: -0.70, z: 0.26, rotY: 0.15 },
        { x:  0.00, z: -0.32, rotY: 0.00 },
        { x:  0.70, z: 0.26, rotY: -0.15 },
        { x:  1.36, z: -0.16, rotY: -0.28 },
        { x:  2.02, z: 0.44, rotY: -0.42 },
      ],
      8: [
        { x: -2.24, z: 0.48, rotY: 0.44 },
        { x: -1.60, z: -0.16, rotY: 0.32 },
        { x: -0.96, z: 0.28, rotY: 0.20 },
        { x: -0.32, z: -0.32, rotY: 0.08 },
        { x:  0.32, z: -0.32, rotY: -0.08 },
        { x:  0.96, z: 0.28, rotY: -0.20 },
        { x:  1.60, z: -0.16, rotY: -0.32 },
        { x:  2.24, z: 0.48, rotY: -0.44 },
      ],
    };
    const slots = layouts[n];
    for (let i = 0; i < n; i++) {
      let s = slots && slots[i];
      if (!s) {
        const u = n > 1 ? (i / (n - 1)) * 2 - 1 : 0;
        s = {
          x: u * Math.min(2.4, 0.34 * n),
          z: (i % 2 === 0 ? 0.32 : -0.22) + u * u * 0.22,
          rotY: -u * 0.42,
        };
      }
      list[i].setPlacement(s.x, 0, s.z, s.rotY);
    }
  }

  _autoFrameCamera() {
    const list = Array.from(this.actors.values()).filter((a) => a.vrm);
    if (!list.length) return;

    let avgHeadY = 0;
    let avgChestY = 0;
    let minX = Infinity;
    let maxX = -Infinity;
    for (const act of list) {
      act.vrm.scene.updateMatrixWorld(true);
      const head = act._getBone("head");
      const chest = act._getBone("upperChest") || act._getBone("chest") || act._getBone("spine");
      const hp = new THREE.Vector3(act.basePos.x, 1.45, act.basePos.z);
      const cp = new THREE.Vector3(act.basePos.x, 1.18, act.basePos.z);
      if (head) head.getWorldPosition(hp);
      if (chest) chest.getWorldPosition(cp);
      avgHeadY += hp.y;
      avgChestY += cp.y;
      minX = Math.min(minX, act.basePos.x);
      maxX = Math.max(maxX, act.basePos.x);
    }
    avgHeadY /= list.length;
    avgChestY /= list.length;

    const aspect = this.camera.aspect || 1.77;
    if (this.isSeatedMode && this.scenePreset !== "studio") {
      const xs = list.map((a) => a.basePos.x);
      const zs = list.map((a) => a.basePos.z);
      const cx = (Math.min(...xs) + Math.max(...xs)) * 0.5;
      const cz = zs.reduce((s, v) => s + v, 0) / zs.length;
      if (!this.groupMode || list.length === 1) {
        this.defaultTarget.set(cx, 0.96, cz + 0.04);
        this.defaultCamPos.set(cx, aspect < 1.0 ? 1.16 : 1.12, cz + (aspect < 1.0 ? 2.34 : 1.94));
      } else {
        const span = Math.max(2.0, (Math.max(...xs) - Math.min(...xs)) + 1.25);
        const vFovRad = THREE.MathUtils.degToRad(this.camera.fov);
        const hFovHalf = Math.atan(Math.tan(vFovRad / 2) * Math.max(0.55, aspect));
        const dist = Math.max(2.7, Math.min(6.4, (span * 0.56) / Math.max(0.22, Math.tan(hFovHalf))));
        this.defaultTarget.set(cx, 0.92, cz + 0.24);
        this.defaultCamPos.set(cx, 1.24, cz + 0.24 + dist);
      }
    } else if (!this.groupMode || list.length === 1) {
      if (aspect < 1.0) {
        const focusY = avgHeadY * 0.46 + avgChestY * 0.54;
        const dist = Math.min(2.05, Math.max(1.62, 1.24 / Math.max(0.55, aspect)));
        this.defaultTarget.set(0, focusY, 0);
        this.defaultCamPos.set(0, focusY + 0.04, dist);
      } else {
        const focusY = avgHeadY * 0.62 + avgChestY * 0.38;
        this.defaultTarget.set(0, focusY, 0);
        this.defaultCamPos.set(0, focusY + 0.05, 1.60);
      }
    } else {
      // 群聊多角色构图（2~8 人）：根据同台跨度与屏幕宽高比自动算最佳全景机位，保证全员上半身+客厅背景完整入框
      const span = Math.max(1.2, (maxX - minX) + (list.length >= 6 ? 1.18 : 1.05));
      const vFovRad = THREE.MathUtils.degToRad(this.camera.fov);
      const hFovHalf = Math.atan(Math.tan(vFovRad / 2) * Math.max(0.55, aspect));
      const neededDist = (span * 0.56) / Math.max(0.22, Math.tan(hFovHalf));
      const dist = Math.max(2.35, Math.min(7.2, neededDist));
      const focusY = list.length >= 5
        ? (avgHeadY * 0.44 + avgChestY * 0.56)
        : (avgHeadY * 0.50 + avgChestY * 0.50);
      this.defaultTarget.set(0, focusY, 0.04);
      this.defaultCamPos.set(0, focusY + (list.length >= 6 ? 0.12 : 0.08), dist);
    }

    this._desiredCamTargetX = this.defaultTarget.x;
    this._camFocusActive = false;
    this.resetCamera();
  }

  resetCamera() {
    this._desiredCamTargetX = this.defaultTarget.x;
    this._camFocusActive = false;
    this.camera.position.copy(this.defaultCamPos);
    this.controls.target.copy(this.defaultTarget);
    this.controls.update();
  }

  setNameplateCallback(cb) {
    this.onNameplatesUpdate = cb;
  }

  setOnActorClick(cb) {
    this.onActorClick = cb;
  }

  setMotionStateCallback(cb) {
    this.onMotionStateChange = cb;
  }

  _emitMotionState() {
    if (typeof this.onMotionStateChange === "function") {
      try {
        this.onMotionStateChange({
          seated: this.isSeatedMode,
          motion: this.currentMotionMeta,
        });
      } catch (_) {}
    }
  }

  _startCameraGlide(camPos, targetPos, duration = 1.05) {
    this._camGlide = {
      fromPos: this.camera.position.clone(),
      toPos: camPos.clone(),
      fromTarget: this.controls.target.clone(),
      toTarget: targetPos.clone(),
      elapsed: 0,
      duration: Math.max(0.2, duration),
    };
  }

  /** 加载并缓存标准 .vrma (VRMC_vrm_animation) 或 Mixamo .fbx 动作资产 */
  async loadMotionAsset(url) {
    if (!url) throw new Error("动作文件地址为空");
    if (this.motionAssetCache.has(url)) {
      return this.motionAssetCache.get(url);
    }
    const cleanPath = url.split("?")[0].toLowerCase();
    const isFbx = cleanPath.endsWith(".fbx");

    const promise = isFbx
      ? new Promise((resolve, reject) => {
          this.fbxLoader.load(
            url,
            (fbxScene) => resolve({ type: "fbx", fbxScene, url }),
            undefined,
            (err) => reject(err || new Error("FBX 动作加载失败"))
          );
        })
      : new Promise((resolve, reject) => {
          this.vrmaLoader.load(
            url,
            (gltf) => {
              const anims = gltf.userData?.vrmAnimations;
              if (!anims || !anims.length) {
                reject(new Error("该文件不包含有效的 VRMC_vrm_animation 动画数据"));
                return;
              }
              resolve({ type: "vrma", vrmAnimation: anims[0], url });
            },
            undefined,
            (err) => reject(err || new Error("VRMA 动作加载失败"))
          );
        });

    try {
      const asset = await promise;
      this.motionAssetCache.set(url, asset);
      return asset;
    } catch (e) {
      this.motionAssetCache.delete(url);
      throw e;
    }
  }

  _buildClipForActor(asset, actor) {
    if (!asset || !actor?.vrm) return null;
    if (asset.type === "vrma") {
      return createVRMAHumanoidOnlyClip(asset.vrmAnimation, actor.vrm);
    }
    if (asset.type === "fbx") {
      return createMixamoAnimationClip(asset.fbxScene, actor.vrm);
    }
    return null;
  }

  /** 计算客厅沙发及围坐单人椅的精确落座坐标（单人坐沙发C位，群聊 2~8 人自动分配沙发3座 + 围坐休闲椅） */
  _getSeatSlots(count) {
    const isLiving = this.scenePreset !== "studio";
    if (!isLiving) {
      // 演播厅模式：原地落座
      const list = Array.from(this.actors.values());
      return list.map((a) => ({ x: a.standPos.x, y: 0, z: a.standPos.z, rotY: a.standRotY }));
    }
    // 客厅大沙发：中心 x=0.28, z=-2.18，坐垫中心 z=-2.15，前缘 -1.73，坐垫顶面 y=0.46
    // 角色锚点放 z=-1.96 时，臀部刚好落在坐垫中后部，小腿自然垂在茶几（后缘 -1.40）前方无穿模
    const sofaCenter = { x: 0.28, y: 0, z: -1.96, rotY: 0.0 };
    const sofaLeft   = { x: -0.58, y: 0, z: -1.96, rotY: 0.12 };
    const sofaRight  = { x:  1.14, y: 0, z: -1.96, rotY: -0.12 };
    const extraSeats = [
      { x: -1.58, y: 0, z: -1.36, rotY:  0.54 },
      { x:  1.96, y: 0, z: -1.20, rotY: -0.58 },
      { x: -1.78, y: 0, z: -0.34, rotY:  0.82 },
      { x:  2.00, y: 0, z: -0.24, rotY: -0.82 },
      { x: -0.76, y: 0, z: -0.14, rotY:  0.34 },
    ];
    if (count <= 1) return [sofaCenter];
    if (count === 2) return [sofaLeft, sofaRight];
    if (count === 3) return [sofaLeft, sofaCenter, sofaRight];
    return [sofaLeft, sofaCenter, sofaRight, ...extraSeats].slice(0, count);
  }

  /** 一键走去坐到客厅沙发/座椅上（支持单人与群聊 2~8 人围坐，保留实时对口型与视线追踪） */
  async sitOnSofa({ instant = false } = {}) {
    const list = Array.from(this.actors.values()).filter((a) => a.vrm);
    if (!list.length) return;

    const sitAsset = await this.loadMotionAsset("/assets/vrma/Sit_Sofa.vrma");
    let walkAsset = null;
    if (!instant && this.scenePreset !== "studio") {
      try {
        walkAsset = await this.loadMotionAsset("/assets/vrma/Walk.vrma");
      } catch (_) {}
    }

    const isLiving = this.scenePreset !== "studio";
    const slots = this._getSeatSlots(list.length);
    this.isSeatedMode = true;
    this.currentMotionMeta = {
      url: "/assets/vrma/Sit_Sofa.vrma",
      label: "坐到沙发",
      loop: true,
      seat: true,
    };

    // 显示或隐藏演播厅座椅 / 群聊围坐单人椅
    if (this._sceneRefs.studioChair) {
      this._sceneRefs.studioChair.visible = !isLiving && !this.groupMode;
      if (!isLiving && !this.groupMode && slots[0]) {
        this._sceneRefs.studioChair.position.set(slots[0].x, 0, slots[0].z - 0.04);
      }
    }
    if (this._sceneRefs.extraSeatsGroup && this._extraChairNodes) {
      const extraNeeded = Math.max(0, list.length - 3);
      this._sceneRefs.extraSeatsGroup.visible = isLiving && this.groupMode && extraNeeded > 0;
      this._extraChairNodes.forEach((node, idx) => {
        node.visible = idx < extraNeeded;
      });
    }

    list.forEach((act, idx) => {
      act._motionReqId++;
      const slot = slots[idx] || slots[slots.length - 1];
      const targetPos = new THREE.Vector3(slot.x, slot.y, slot.z);
      const dist = act.basePos.distanceTo(targetPos);

      const enterSit = () => {
        act.isSeated = true;
        act.setPlacement(slot.x, slot.y, slot.z, slot.rotY, { updateStand: false });
        const sitClip = this._buildClipForActor(sitAsset, act);
        if (sitClip) {
          act.playMotionClip(sitClip, {
            url: "/assets/vrma/Sit_Sofa.vrma",
            label: "坐到沙发",
            loop: true,
            seat: true,
            fadeSec: 0.36,
            startOffset: idx * 0.85,
          });
        }
      };

      if (instant || dist < 0.12 || !walkAsset) {
        act.locomotion = null;
        enterSit();
      } else {
        act.isSeated = false;
        const walkClip = this._buildClipForActor(walkAsset, act);
        if (walkClip) {
          act.playMotionClip(walkClip, {
            url: "/assets/vrma/Walk.vrma",
            label: "走向沙发",
            loop: true,
            seat: false,
            fadeSec: 0.22,
            timeScale: 1.15,
            startOffset: idx * 0.25,
          });
        }
        const walkYaw = Math.atan2(targetPos.x - act.basePos.x, targetPos.z - act.basePos.z);
        act.locomotion = {
          phase: "walk",
          elapsed: 0,
          fromPos: act.basePos.clone(),
          toPos: targetPos,
          walkYaw,
          walkDur: Math.min(1.65, Math.max(0.75, dist / 1.45)),
          turnDur: 0.42,
          turnFromYaw: walkYaw,
          finalRotY: slot.rotY,
          onArrive: () => enterSit(),
        };
      }
    });

    // 平滑推进镜头构图，自然呈现落座客厅沙发画面
    const aspect = this.camera.aspect || 1.77;
    if (isLiving) {
      if (!this.groupMode || list.length === 1) {
        const tgt = new THREE.Vector3(0.28, 0.96, -1.92);
        const pos = aspect < 1.0
          ? new THREE.Vector3(0.28, 1.16, 0.38)
          : new THREE.Vector3(0.28, 1.12, -0.02);
        this.defaultTarget.copy(tgt);
        this.defaultCamPos.copy(pos);
        if (instant) this.resetCamera();
        else this._startCameraGlide(pos, tgt, 1.15);
      } else {
        const xs = slots.map((s) => s.x);
        const cx = (Math.min(...xs) + Math.max(...xs)) * 0.5;
        const span = Math.max(2.0, (Math.max(...xs) - Math.min(...xs)) + 1.25);
        const vFovRad = THREE.MathUtils.degToRad(this.camera.fov);
        const hFovHalf = Math.atan(Math.tan(vFovRad / 2) * Math.max(0.55, aspect));
        const dist = Math.max(2.7, Math.min(6.4, (span * 0.56) / Math.max(0.22, Math.tan(hFovHalf))));
        const tgt = new THREE.Vector3(cx, 0.92, -1.68);
        const pos = new THREE.Vector3(cx, 1.24, -1.68 + dist);
        this.defaultTarget.copy(tgt);
        this.defaultCamPos.copy(pos);
        if (instant) this.resetCamera();
        else this._startCameraGlide(pos, tgt, 1.15);
      }
    }

    this._emitMotionState();
    this.onStatus(this.groupMode ? `已落座客厅 (${list.length} 人围坐)` : "已落座沙发");
  }

  /** 从沙发/座椅起立并自然走回地毯站位 */
  async standUp({ instant = false, silent = false } = {}) {
    const list = Array.from(this.actors.values()).filter((a) => a.vrm);
    const wasSeated = this.isSeatedMode;
    this.isSeatedMode = false;
    if (this.currentMotionMeta?.seat) {
      this.currentMotionMeta = null;
    }

    if (this._sceneRefs.studioChair) this._sceneRefs.studioChair.visible = false;
    if (this._sceneRefs.extraSeatsGroup) this._sceneRefs.extraSeatsGroup.visible = false;

    let walkAsset = null;
    if (!instant && wasSeated && this.scenePreset !== "studio") {
      try {
        walkAsset = await this.loadMotionAsset("/assets/vrma/Walk.vrma");
      } catch (_) {}
    }

    for (let idx = 0; idx < list.length; idx++) {
      const act = list[idx];
      act._motionReqId++;
      act.isSeated = false;
      const targetPos = act.standPos.clone();
      const dist = act.basePos.distanceTo(targetPos);

      const finishStand = () => {
        act.setPlacement(targetPos.x, targetPos.y, targetPos.z, act.standRotY, { updateStand: false });
        act.stopMotion(instant);
      };

      if (instant || dist < 0.12 || !walkAsset) {
        act.locomotion = null;
        finishStand();
      } else {
        const walkClip = this._buildClipForActor(walkAsset, act);
        if (walkClip) {
          act.playMotionClip(walkClip, {
            url: "/assets/vrma/Walk.vrma",
            label: "走回台前",
            loop: true,
            seat: false,
            fadeSec: 0.25,
            timeScale: 1.15,
            startOffset: idx * 0.22,
          });
        }
        const walkYaw = Math.atan2(targetPos.x - act.basePos.x, targetPos.z - act.basePos.z);
        act.locomotion = {
          phase: "walk",
          elapsed: 0,
          fromPos: act.basePos.clone(),
          toPos: targetPos,
          walkYaw,
          walkDur: Math.min(1.55, Math.max(0.7, dist / 1.45)),
          turnDur: 0.36,
          turnFromYaw: walkYaw,
          finalRotY: act.standRotY,
          onArrive: () => finishStand(),
        };
      }
    }

    // 恢复站立默认镜头构图
    const prevCam = this.camera.position.clone();
    const prevTgt = this.controls.target.clone();
    this._autoFrameCamera();
    if (!instant && wasSeated) {
      const dstPos = this.defaultCamPos.clone();
      const dstTgt = this.defaultTarget.clone();
      this.camera.position.copy(prevCam);
      this.controls.target.copy(prevTgt);
      this._startCameraGlide(dstPos, dstTgt, 1.05);
    }

    this._emitMotionState();
    if (!silent) {
      this.onStatus(this.groupMode ? `3D 群聊舞台就绪 (${list.length} 人同台)` : "已起立回位");
    }
  }

  async toggleSofaSeat() {
    if (this.isSeatedMode) {
      await this.standUp();
      return false;
    }
    await this.sitOnSofa();
    return true;
  }

  /**
   * 播放任意 .vrma 或 Mixamo .fbx 全身动作
   * opts: { label, loop, seat, actorId, timeScale }
   */
  async playMotion(url, opts = {}) {
    if (!url) return;
    if (opts.seat || /sit_sofa\.vrma$/i.test(url)) {
      await this.sitOnSofa({ instant: !!opts.instant });
      return;
    }

    // 播放站立全身动捕动作前，如当前正坐在沙发上，先快捷起身回位防穿模
    if (this.isSeatedMode && !opts.keepSeated) {
      await this.standUp({ instant: true, silent: true });
    }

    const targets = opts.actorId
      ? [this.actors.get(opts.actorId)].filter((a) => a?.vrm)
      : Array.from(this.actors.values()).filter((a) => a.vrm);
    if (!targets.length) return;

    const label = opts.label || url.split("/").pop().replace(/\.(vrma|fbx)$/i, "");
    const loop = !!opts.loop;
    this.onStatus(`加载全身动作: ${label}...`);

    const asset = await this.loadMotionAsset(url);
    this.currentMotionMeta = { url, label, loop, seat: false };
    this._emitMotionState();

    targets.forEach((act, idx) => {
      act._motionReqId++;
      act.locomotion = null;
      act.isSeated = false;
      const clip = this._buildClipForActor(asset, act);
      if (!clip) return;
      act.playMotionClip(clip, {
        url,
        label,
        loop,
        seat: false,
        fadeSec: 0.30,
        fadeOutSec: 0.38,
        timeScale: opts.timeScale || 1.0,
        startOffset: loop ? idx * 0.32 : 0,
        onComplete: () => {
          if (idx === 0 && this.currentMotionMeta?.url === url && !loop) {
            this.currentMotionMeta = null;
            this._emitMotionState();
          }
        },
      });
    });

    this.onStatus(`动作播放中: ${label}`);
  }

  stopMotion({ standUp = false } = {}) {
    if (standUp && this.isSeatedMode) {
      this.standUp();
      return;
    }
    for (const act of this.actors.values()) {
      act.locomotion = null;
      if (this.isSeatedMode && act.isSeated) continue;
      act.stopMotion(false);
    }
    if (!this.isSeatedMode) {
      this.currentMotionMeta = null;
    }
    this._emitMotionState();
  }

  setCameraGaze(gaze) {
    if (!gaze || !gaze.active) {
      this.cameraGaze.active = false;
      this.cameraGaze.detected = false;
      return;
    }
    this.cameraGaze.active = true;
    this.cameraGaze.detected = !!gaze.detected;
    if (gaze.detected) {
      this.cameraGaze.x = Math.max(-1, Math.min(1, Number(gaze.x) || 0));
      this.cameraGaze.y = Math.max(-1, Math.min(1, Number(gaze.y) || 0));
      this.cameraGaze.proximity = Math.max(0, Math.min(1, Number(gaze.proximity) || 0.35));
      this.cameraGaze.roll = Math.max(-0.45, Math.min(0.45, Number(gaze.roll) || 0));
    }
  }

  setGazeCalibration(calib = {}) {
    if (calib.offsetX !== undefined && Number.isFinite(Number(calib.offsetX))) {
      this.gazeCalibration.offsetX = Math.max(-1, Math.min(1, Number(calib.offsetX)));
    }
    if (calib.offsetY !== undefined && Number.isFinite(Number(calib.offsetY))) {
      this.gazeCalibration.offsetY = Math.max(-1, Math.min(1, Number(calib.offsetY)));
    }
  }

  /** 兼容单人模式：设置全体或单人状态 */
  setState(nextState) {
    if (nextState !== "speaking") {
      this.activeAudio = null;
      this.activeTimeline = null;
      if (this.groupMode) {
        this.activeSpeakerId = null;
        this.speakTargetId = "user";
        this._desiredCamTargetX = this.defaultTarget.x;
        this._camFocusActive = true;
      }
    }
    if (!this.groupMode) {
      const solo = this.actors.get(this.singleActorId);
      if (solo) solo.setState(nextState, this.elapsed);
    } else {
      for (const act of this.actors.values()) {
        act.setState(nextState, this.elapsed);
      }
    }
  }

  /** 群聊专用：指定当前发言者与对话目标，其余角色自动进入倾听并转头看发言者 */
  setActiveSpeaker(actorId, targetId = "user") {
    this.activeSpeakerId = actorId || null;
    this.speakTargetId = targetId || "user";
    for (const [id, act] of this.actors.entries()) {
      if (id === actorId) {
        act.state = "speaking";
      } else {
        act.state = actorId ? "listening" : "idle";
      }
    }
    // 镜头轻微向发言者偏移一点点（短剧模式由导演运镜接管，不冲突）
    if (this.groupMode && !this.dramaMode) {
      const sp = actorId ? this.actors.get(actorId) : null;
      this._desiredCamTargetX = sp ? sp.basePos.x * 0.24 : this.defaultTarget.x;
      this._camFocusActive = true;
    }
  }

  /** 情景短剧模式开关：启用后演员对戏时更专注于彼此对视，并开放导演电影感运镜 */
  setDramaMode(enabled) {
    this.dramaMode = !!enabled;
    if (!this.dramaMode) {
      this._camFocusActive = false;
    }
  }

  /** 短剧单角色独立全身动捕动作（不打断同台其他角色，坐姿/行走落座期间自动跳过防跳变与穿模） */
  async playActorMotion(actorId, url, opts = {}) {
    if (!actorId || !url) return false;
    const act = this.actors.get(actorId);
    if (!act || !act.vrm) return false;
    if ((this.isSeatedMode || act.isSeated) && !opts.allowWhileSeated) {
      return false;
    }
    if (act.locomotion) {
      return false;
    }
    const reqId = ++act._motionReqId;
    try {
      const asset = await this.loadMotionAsset(url);
      if (!act.vrm || act._motionReqId !== reqId) return false;
      if (((this.isSeatedMode || act.isSeated) && !opts.allowWhileSeated) || act.locomotion) {
        return false;
      }
      const clip = this._buildClipForActor(asset, act);
      if (!clip) return false;
      act.playMotionClip(clip, {
        url,
        label: opts.label || "剧情动作",
        loop: !!opts.loop,
        seat: false,
        fadeSec: opts.fadeSec ?? 0.30,
        fadeOutSec: opts.fadeOutSec ?? 0.38,
        timeScale: opts.timeScale || 1.0,
        startOffset: 0,
      });
      return true;
    } catch (err) {
      console.warn("[playActorMotion]", err);
      return false;
    }
  }

  /** 情景短剧电影感运镜：wide(全景) / closeup(单人近景) / two_shot(双人对戏) / reaction(反应镜头) */
  setDramaCamera(shotType = "wide", { focusId = null, targetId = null, duration = 0.85 } = {}) {
    if (!this.camera || !this.controls) return;
    this._camFocusActive = false;

    const aspect = this.camera.aspect || 1.77;
    const isPortrait = aspect < 1.0;

    if (shotType === "wide" || !this.groupMode || this.actors.size === 0) {
      this._startCameraGlide(this.defaultCamPos, this.defaultTarget, duration);
      return;
    }

    // 单人剧本杀/独角戏也支持柔和推近特写与全景切回
    if (this.actors.size === 1) {
      const soloAct = Array.from(this.actors.values())[0];
      const anchor = (() => {
        if (!soloAct || !soloAct.vrm) return null;
        const head = soloAct._getBone("head");
        const chest = soloAct._getBone("upperChest") || soloAct._getBone("chest") || soloAct._getBone("spine");
        const hp = new THREE.Vector3(soloAct.basePos.x, soloAct.isSeated ? 1.12 : 1.46, soloAct.basePos.z);
        const cp = new THREE.Vector3(soloAct.basePos.x, soloAct.isSeated ? 0.90 : 1.18, soloAct.basePos.z);
        if (head) head.getWorldPosition(hp);
        if (chest) chest.getWorldPosition(cp);
        return new THREE.Vector3((hp.x + cp.x) * 0.5, hp.y * 0.62 + cp.y * 0.38, (hp.z + cp.z) * 0.5);
      })();
      if (anchor && (shotType === "closeup" || shotType === "reaction")) {
        const dist = isPortrait ? 1.56 : 1.28;
        const camPos = new THREE.Vector3(anchor.x + 0.08, anchor.y + 0.03, anchor.z + dist);
        this._startCameraGlide(camPos, anchor, duration);
      } else {
        this._startCameraGlide(this.defaultCamPos, this.defaultTarget, duration);
      }
      return;
    }

    const focusAct = focusId ? this.actors.get(focusId) : null;
    const targetAct = targetId && targetId !== "user" && targetId !== "all" ? this.actors.get(targetId) : null;

    const getActorAnchor = (act) => {
      if (!act || !act.vrm) return null;
      const head = act._getBone("head");
      const chest = act._getBone("upperChest") || act._getBone("chest") || act._getBone("spine");
      const hp = new THREE.Vector3(act.basePos.x, act.isSeated ? 1.12 : 1.46, act.basePos.z);
      const cp = new THREE.Vector3(act.basePos.x, act.isSeated ? 0.90 : 1.18, act.basePos.z);
      if (head) head.getWorldPosition(hp);
      if (chest) chest.getWorldPosition(cp);
      return new THREE.Vector3(
        (hp.x + cp.x) * 0.5,
        hp.y * 0.58 + cp.y * 0.42,
        (hp.z + cp.z) * 0.5
      );
    };

    if (shotType === "reaction") {
      const reactAct = targetAct || Array.from(this.actors.values()).find((a) => a.id !== focusId && a.vrm);
      const anchor = getActorAnchor(reactAct);
      if (!anchor) {
        this._startCameraGlide(this.defaultCamPos, this.defaultTarget, duration);
        return;
      }
      const dist = isPortrait ? 1.88 : 1.56;
      const angleX = reactAct.basePos.x * 0.16;
      const camPos = new THREE.Vector3(anchor.x + angleX, anchor.y + 0.05, anchor.z + dist);
      this._startCameraGlide(camPos, anchor, duration);
      return;
    }

    if (shotType === "two_shot" && focusAct && targetAct && focusAct.id !== targetAct.id) {
      const a1 = getActorAnchor(focusAct);
      const a2 = getActorAnchor(targetAct);
      if (a1 && a2) {
        const mid = a1.clone().add(a2).multiplyScalar(0.5);
        const span = Math.max(1.05, a1.distanceTo(a2) + 0.92);
        const vFovRad = THREE.MathUtils.degToRad(this.camera.fov);
        const hFovHalf = Math.atan(Math.tan(vFovRad / 2) * Math.max(0.55, aspect));
        const dist = Math.max(1.85, Math.min(4.6, (span * 0.58) / Math.max(0.24, Math.tan(hFovHalf))));
        const camPos = new THREE.Vector3(mid.x * 0.85, mid.y + 0.06, mid.z + dist);
        this._startCameraGlide(camPos, mid, duration);
        return;
      }
    }

    // closeup（或 two_shot 找不到对戏对象时降级为单人近景）
    const anchor = getActorAnchor(focusAct);
    if (!anchor) {
      this._startCameraGlide(this.defaultCamPos, this.defaultTarget, duration);
      return;
    }
    const dist = isPortrait ? 1.82 : 1.48;
    const slightOffset = focusAct.basePos.x >= 0 ? -0.14 : 0.14;
    const camPos = new THREE.Vector3(anchor.x + slightOffset, anchor.y + 0.04, anchor.z + dist);
    this._startCameraGlide(camPos, anchor, duration);
  }

  /** 群聊专用：给任意角色独立触发表情和动作（不影响其他角色！） */
  setActorReaction(actorId, { emotion = null, gesture = null, holdSec = 3.2 } = {}) {
    const act = this.actors.get(actorId);
    if (!act) return;
    if (emotion) act.setEmotion(emotion, holdSec);
    if (gesture) act.triggerGesture(gesture, Math.min(holdSec, 2.8), this.elapsed);
  }

  setEmotion(name, holdSec = 3.2) {
    if (!this.groupMode) {
      const solo = this.actors.get(this.singleActorId);
      if (solo) solo.setEmotion(name, holdSec);
    } else {
      for (const act of this.actors.values()) act.setEmotion(name, holdSec);
    }
  }

  triggerGesture(name, durationSec = 2.6) {
    if (!this.groupMode) {
      const solo = this.actors.get(this.singleActorId);
      if (solo) solo.triggerGesture(name, durationSec, this.elapsed);
    } else {
      for (const act of this.actors.values()) act.triggerGesture(name, durationSec, this.elapsed);
    }
  }

  ensureAudioAnalyser() {
    if (!this.audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      this.audioCtx = new AC();
      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = 1024;
      this.analyser.smoothingTimeConstant = 0.35;
      this.analyser.connect(this.audioCtx.destination);
      this.timeData = new Float32Array(this.analyser.fftSize);
      this.freqData = new Uint8Array(this.analyser.frequencyBinCount);
    }
    if (this.audioCtx.state === "suspended") {
      this.audioCtx.resume().catch(() => {});
    }
    if (!this._audioUnlocked && this.audioCtx) {
      try {
        const silent = this.audioCtx.createBuffer(1, 1, 22050);
        const src = this.audioCtx.createBufferSource();
        src.buffer = silent;
        src.connect(this.audioCtx.destination);
        src.start(0);
        this._audioUnlocked = true;
      } catch (_) {}
    }
    return this.audioCtx;
  }

  stopActiveAudio() {
    if (this._activeAudioTimer) {
      clearTimeout(this._activeAudioTimer);
      this._activeAudioTimer = null;
    }
    if (this._activeBufferSource) {
      try {
        this._activeBufferSource.onended = null;
        this._activeBufferSource.stop(0);
        this._activeBufferSource.disconnect();
      } catch (_) {}
      this._activeBufferSource = null;
    }
    const resolvePrev = this._activeAudioDone;
    this._activeAudioDone = null;
    this.activeAudio = null;
    this.activeTimeline = null;
    if (typeof resolvePrev === "function") {
      try { resolvePrev(); } catch (_) {}
    }
  }

  async playAudioBufferBlob(blob, timeline = null, opts = {}) {
    return this.playAudioBufferBlobForActor(this.groupMode ? this.activeSpeakerId : this.singleActorId, blob, timeline, opts);
  }

  /** 播放指定角色的语音并将口型与动作时间轴精确驱动到该角色 */
  async playAudioBufferBlobForActor(actorId, blob, timeline = null, { onStart = null, isCancelled = null, targetId = "user" } = {}) {
    const ctx = this.ensureAudioAnalyser();
    if (!ctx) throw new Error("AudioContext 不可用");
    if (ctx.state === "suspended" || ctx.state === "interrupted") {
      try {
        await Promise.race([
          ctx.resume(),
          new Promise((r) => setTimeout(r, 650)),
        ]);
      } catch (_) {}
    }
    if (isCancelled && isCancelled()) return;
    if (ctx.state !== "running") {
      throw new Error(`AudioContext 未激活(${ctx.state})`);
    }
    const rawBuf = await blob.arrayBuffer();
    if (isCancelled && isCancelled()) return;

    const decoded = await new Promise((resolve, reject) => {
      const p = ctx.decodeAudioData(rawBuf.slice(0), resolve, reject);
      if (p && typeof p.then === "function") p.then(resolve, reject);
    });
    if (isCancelled && isCancelled()) return;

    this.stopActiveAudio();
    if (this.groupMode && actorId) {
      this.setActiveSpeaker(actorId, targetId);
    } else if (this.groupMode && !actorId) {
      this.setActiveSpeaker(null, "user");
    } else if (!this.groupMode) {
      this.activeSpeakerId = this.singleActorId;
    }

    await new Promise((resolve) => {
      const src = ctx.createBufferSource();
      src.buffer = decoded;
      src.connect(this.analyser);
      const startAt = ctx.currentTime;
      this._activeBufferSource = src;
      this.activeTimeline = timeline;
      this.activeAudio = {
        get currentTime() {
          return Math.max(0, ctx.currentTime - startAt);
        },
      };
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        if (this._activeAudioTimer) {
          clearTimeout(this._activeAudioTimer);
          this._activeAudioTimer = null;
        }
        if (this._activeAudioDone === done) {
          this._activeAudioDone = null;
        }
        if (this._activeBufferSource === src) {
          this._activeBufferSource = null;
          this.activeAudio = null;
          this.activeTimeline = null;
        }
        try { src.disconnect(); } catch (_) {}
        resolve();
      };
      this._activeAudioDone = done;
      src.onended = done;
      const maxWaitMs = Math.max(4500, Math.ceil((decoded.duration || 1) * 1000) + 3500);
      this._activeAudioTimer = setTimeout(done, maxWaitMs);
      try {
        src.start(0);
        if (onStart) onStart();
      } catch (_) {
        done();
      }
    });
  }

  attachAudioElement(audioEl, timeline = null, actorId = null) {
    if (!audioEl) return;
    if (actorId) this.activeSpeakerId = actorId;
    this.activeAudio = audioEl;
    this.activeTimeline = timeline;
    try {
      this.ensureAudioAnalyser();
      if (!this.connectedSources.has(audioEl)) {
        const src = this.audioCtx.createMediaElementSource(audioEl);
        src.connect(this.analyser);
        this.connectedSources.set(audioEl, src);
      }
    } catch (e) {
      console.warn("3D audio attach skipped:", e);
    }
  }

  _updateSharedInputs(dt) {
    this.smoothPointer.x += (this.pointer.x - this.smoothPointer.x) * Math.min(1, dt * 5);
    this.smoothPointer.y += (this.pointer.y - this.smoothPointer.y) * Math.min(1, dt * 5);

    const targetWeight = (this.cameraGaze.active && this.cameraGaze.detected) ? 1.0 : 0.0;
    const weightRate = targetWeight > this.cameraGaze.weight ? 6.5 : 2.2;
    this.cameraGaze.weight += (targetWeight - this.cameraGaze.weight) * Math.min(1, dt * weightRate);

    const camTargetX = targetWeight > 0 ? this.cameraGaze.x : 0;
    const camTargetY = targetWeight > 0 ? this.cameraGaze.y : 0;
    const camTargetRoll = targetWeight > 0 ? this.cameraGaze.roll : 0;
    const camTargetProx = targetWeight > 0 ? this.cameraGaze.proximity : 0.35;
    const followRate = Math.min(1, dt * 11);
    this.cameraGaze.smoothX += (camTargetX - this.cameraGaze.smoothX) * followRate;
    this.cameraGaze.smoothY += (camTargetY - this.cameraGaze.smoothY) * followRate;
    this.cameraGaze.smoothRoll += (camTargetRoll - this.cameraGaze.smoothRoll) * Math.min(1, dt * 6);
    this.cameraGaze.smoothProx += (camTargetProx - this.cameraGaze.smoothProx) * Math.min(1, dt * 5);

    this.camera.updateMatrixWorld();
    this._camRight.setFromMatrixColumn(this.camera.matrixWorld, 0).normalize();
    this._camUp.setFromMatrixColumn(this.camera.matrixWorld, 1).normalize();
    this._camForward.setFromMatrixColumn(this.camera.matrixWorld, 2).normalize();
  }

  _resolveLookTarget(actor, activeSpeaker) {
    if (!this.groupMode || this.actors.size <= 1) return null;
    if (activeSpeaker && activeSpeaker.vrm) {
      if (actor.id !== activeSpeaker.id) {
        // 短剧模式听众几乎全程专注看对手演员；群聊模式偶尔扫一眼用户保持参与感
        const glanceUser = !this.dramaMode && (Math.sin(this.elapsed * 0.45 + actor.phaseOffset) > 0.84);
        return glanceUser ? null : activeSpeaker;
      } else {
        // 发言者如果正在回应某位角色，短剧模式下专注与对手戏演员对视
        const targetActor = (this.speakTargetId && this.speakTargetId !== "user" && this.speakTargetId !== "all")
          ? this.actors.get(this.speakTargetId)
          : null;
        if (targetActor && targetActor.id !== actor.id) {
          if (this.dramaMode) {
            return targetActor;
          }
          const lookAtPeer = Math.sin(this.elapsed * 0.72) > -0.25;
          return lookAtPeer ? targetActor : null;
        }
      }
    }
    return null;
  }

  _emitNameplateProjections() {
    if (!this.groupMode || typeof this.onNameplatesUpdate !== "function") return;
    const w = this.container.clientWidth || 1;
    const h = this.container.clientHeight || 1;
    const list = [];
    for (const act of this.actors.values()) {
      if (!act.vrm) continue;
      this._projVec.copy(act.headWorldPos);
      this._projVec.y += 0.24;
      this._projVec.project(this.camera);
      const visible = this._projVec.z >= -1 && this._projVec.z <= 1;
      const sx = (this._projVec.x * 0.5 + 0.5) * w;
      const sy = (-this._projVec.y * 0.5 + 0.5) * h;
      list.push({
        id: act.id,
        x: sx,
        y: sy,
        visible,
        speaking: act.id === this.activeSpeakerId && act.state === "speaking",
      });
    }
    this.onNameplatesUpdate(list);
  }

  _animate() {
    requestAnimationFrame(() => this._animate());
    const dt = Math.min(0.05, this.clock.getDelta());
    this.elapsed += dt;

    this._updateSharedInputs(dt);

    // 落座/起立镜头平滑推拉过渡
    if (this._camGlide) {
      this._camGlide.elapsed += dt;
      const p = Math.min(1, this._camGlide.elapsed / this._camGlide.duration);
      const ease = p * p * (3 - 2 * p);
      this.camera.position.lerpVectors(this._camGlide.fromPos, this._camGlide.toPos, ease);
      this.controls.target.lerpVectors(this._camGlide.fromTarget, this._camGlide.toTarget, ease);
      if (p >= 1) this._camGlide = null;
    }

    // 群聊模式平滑焦点跟随
    if (this.groupMode && this._camFocusActive && !this._camGlide) {
      const dx = this._desiredCamTargetX - this.controls.target.x;
      if (Math.abs(dx) > 0.002) {
        this.controls.target.x += dx * Math.min(1, dt * 2.8);
      } else {
        this._camFocusActive = false;
      }
    }

    const activeSpeaker = this.activeSpeakerId ? this.actors.get(this.activeSpeakerId) : null;
    for (const act of this.actors.values()) {
      const isSp = this.groupMode ? (act.id === this.activeSpeakerId) : (act.id === this.singleActorId);
      const lookTgt = this._resolveLookTarget(act, activeSpeaker);
      act.update(dt, this, isSp, lookTgt);
    }

    if (this.bokehPoints) {
      this.bokehPoints.rotation.y = this.elapsed * 0.025;
    }
    if (this._sceneRefs.candleFlame && this.livingRoomGroup && this.livingRoomGroup.visible) {
      const f = 1.0 + Math.sin(this.elapsed * 9.3) * 0.07 + Math.sin(this.elapsed * 15.7) * 0.04;
      this._sceneRefs.candleFlame.scale.set(0.8 * f, 1.6 * (0.94 + f * 0.08), 0.8 * f);
    }
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
    this._emitNameplateProjections();
  }
}
