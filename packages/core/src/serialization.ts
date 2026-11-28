// Copyright (C) 2026 Meowrium
// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

/**
 * 日志序列化的「定制序列化器」注册表。
 *
 * `serializeImpl`（`./log.ts`）是手写的递归 walker：对原型不是
 * `Object.prototype` / `null` 的对象（即 class 实例）一律 `return null`，
 * 因此像 `DamageOrHealEventArg` / `ReactionEventArg` 这类事件参数整体丢失。
 *
 * 本模块提供一张按构造函数索引的注册表，让领域类在不被序列化器反向依赖的
 * 前提下声明「落盘日志里长什么样」：
 *
 * ```ts
 * registerLogSerializer(DamageOrHealEventArg, (e) => ({ ... }))
 * ```
 *
 * 定制序列化函数返回一个 **plain 快照**（其字段值可以是任意对象，会被
 * `serializeImpl` 继续递归分派），返回 `null` 表示「不序列化」（与现状一致）。
 * `serializeImpl` 以**原实例**为 store key，因此同一实例出现在多处
 * （如 `pushPhaseDamageLog.damageEvent` 与 `players[w].phaseDamageLog[]`）
 * 只会被序列化一次，后续引用退化为 `{ $: index }`。
 *
 * 注册表为空时 `serializeImpl` 的行为与不引入本机制时**逐字节一致**，
 * 便于灰度与 A/B 对比。
 *
 * 注意：本模块必须保持为**叶子模块**（不得 import 任何运行时代码），
 * 否则会与 `./base/skill` 形成循环依赖。领域类侧只允许 `import type`。
 */

/**
 * 定制序列化函数。入参是原实例，返回值是该实例的 plain 快照
 * （字段值会再交给 `serializeImpl` 递归处理）；返回 `null` 表示跳过
 * （在日志中落为 `null`，等同 class 实例的现状行为）。
 */
export type CustomLogSerializer<T = unknown> = (
  value: T,
) => Record<string, unknown> | null;

/** 用 `Map` 而非 `WeakMap`：构造函数是模块级长生命周期对象，且需要支持清空。 */
const CUSTOM_SERIALIZERS = new Map<Function, CustomLogSerializer<any>>();

/**
 * 为某个构造函数（及其子类，见 `findLogSerializer`）注册日志序列化器。
 * 重复注册同一构造函数时后者覆盖前者。
 */
export function registerLogSerializer<T>(
  ctor: Function,
  serializer: CustomLogSerializer<T>,
): void {
  CUSTOM_SERIALIZERS.set(ctor, serializer as CustomLogSerializer<any>);
}

/** 注销某个构造函数的序列化器。返回是否确有注销。 */
export function unregisterLogSerializer(ctor: Function): boolean {
  return CUSTOM_SERIALIZERS.delete(ctor);
}

/** 清空整张注册表（A/B 对比、单测反向验证用）。 */
export function clearLogSerializers(): void {
  CUSTOM_SERIALIZERS.clear();
}

/**
 * 沿原型链查找适用于 `value` 的定制序列化器：注册 `DamageOrHealEventArg`
 * 后，其子类（`ModifyDamage1EventArg` 等）实例也会命中。
 */
export function findLogSerializer(
  value: object,
): CustomLogSerializer<any> | undefined {
  if (CUSTOM_SERIALIZERS.size === 0) {
    return undefined;
  }
  let proto: object | null = Object.getPrototypeOf(value);
  while (proto !== null) {
    const ctor = (proto as { constructor?: unknown }).constructor;
    if (typeof ctor === "function") {
      const serializer = CUSTOM_SERIALIZERS.get(ctor);
      if (serializer !== undefined) {
        return serializer;
      }
    }
    proto = Object.getPrototypeOf(proto);
  }
  return undefined;
}
