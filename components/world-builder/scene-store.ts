/**
 * 筑境 — 场景状态管理
 * 纯 React state，不引入额外状态库
 */
import * as THREE from "three";
import { GLTFLoader } from "three-stdlib";

export interface SceneObject {
  id: string;
  modelUrl: string;
  name: string;
  position: [number, number, number];
  rotation: [number, number, number];
  scale: [number, number, number];
  light?: LightData;
  /** 角色化身：绑定的角色 id（头顶名牌 + 点击简介卡） */
  characterId?: string;
}

export type LightType = "point" | "spot" | "area" | "directional";

export interface LightData {
  type: LightType;
  color: string;
  intensity: number;
  range: number;       // 点光源/射灯 照射范围
  angle: number;       // 射灯 锥角 (弧度)
  penumbra: number;    // 射灯 边缘柔和度 0-1
  width: number;       // 面光源 宽
  height: number;      // 面光源 高
}

export function createDefaultLight(type: LightType): LightData {
  return {
    type,
    color: type === "point" ? "#ffcc66" : "#ffffff",
    intensity: type === "area" ? 5 : type === "directional" ? 1.5 : 10,
    range: 15,
    angle: Math.PI / 6,
    penumbra: 0.5,
    width: 2,
    height: 2,
  };
}

export interface PresetModel {
  name: string;
  url: string;
  category: "结构" | "家具" | "装饰" | "道具" | "地形" | "灯光";
}

export const PRESET_MODELS: PresetModel[] = [
  // 灯光
  { name: "暖黄灯泡", url: "light://point-warm", category: "灯光" },
  { name: "冷白灯泡", url: "light://point-cool", category: "灯光" },
  { name: "聚光灯", url: "light://spot", category: "灯光" },
  { name: "方向光", url: "light://directional", category: "灯光" },
];

// 模型包围盒缓存
const boxCache = new Map<string, THREE.Vector3>();

export async function getModelSize(url: string): Promise<[number, number, number]> {
  if (url.startsWith("primitive://") || url.startsWith("light://")) {
    return [1, 1, 1];
  }
  if (boxCache.has(url)) {
    const s = boxCache.get(url)!;
    return [s.x, s.y, s.z];
  }
  const loader = new GLTFLoader();
  const gltf: any = await new Promise((resolve, reject) => {
    loader.load(url, resolve, undefined, reject);
  });
  const box = new THREE.Box3().setFromObject(gltf.scene);
  const size = box.getSize(new THREE.Vector3());
  boxCache.set(url, size);
  // 清理
  gltf.scene.traverse((child: any) => {
    child.geometry?.dispose();
    const mats = Array.isArray(child.material) ? child.material : [child.material];
    mats.forEach((m: any) => m?.dispose?.());
  });
  return [size.x, size.y, size.z];
}

let _idCounter = 0;
export function createSceneObject(modelUrl: string, name: string, position?: [number, number, number], characterId?: string): SceneObject {
  const obj: SceneObject = {
    id: `obj_${++_idCounter}_${Date.now()}`,
    modelUrl,
    name,
    position: position ?? [0, 0, 0],
    rotation: [0, 0, 0],
    scale: [1, 1, 1],
    ...(characterId ? { characterId } : {}),
  };

  // 灯光对象自动附带灯光数据
  if (modelUrl.startsWith("light://")) {
    const map: Record<string, LightType> = {
      "light://point-warm": "point",
      "light://point-cool": "point",
      "light://spot": "spot",
      "light://area": "area",
      "light://directional": "directional",
    };
    const type = map[modelUrl] || "point";
    const light = createDefaultLight(type);
    if (modelUrl === "light://point-cool") light.color = "#ffffff";
    obj.light = light;
  }

  return obj;
}
