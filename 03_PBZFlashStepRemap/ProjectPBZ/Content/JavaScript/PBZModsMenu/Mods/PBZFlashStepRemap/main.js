"use strict";

// PBZFlashStepRemap - 将瞬身按键改为「防御 + 跳跃」
// 原理：
// 1. 原地移除 AIM_Hun_Dash 中 Ability.Action.Hun.SpecialDash 触发项（保留 DeflectDash 与普通闪避），
//    使「防御 + 闪避 (LB+B / 右键+Shift)」恢复为普通闪避；
// 2. 为 AIM_Hun_Jump 的跳跃动作添加 IgnoredTag (CharacterState.AbilityState.Stance.HoldingStanceKey)，
//    使按住防御时按跳跃不会误跳；
// 3. 在玩家按住防御 (HoldingStanceKey) 且处于地面 (CharacterState.Space.Ground) 按下跳跃键
//    (手柄 A / PS × / 键盘 Space / IA_Jump) 时，通过 UE5 GAS 原生接口
//    asc.TryActivateAbilitiesByTag(Ability.Action.Hun.SpecialDash, true) 发动原版瞬身，
//    完整保留原版杀气消耗、冷却、霸体/破防校验、收刀/拔刀派生与取消防御姿态行为。

const MOD_ID = "PBZFlashStepRemap";
const MOD_VERSION = "2.0.1";
const SPECIAL_DASH_TAG_NAME = "Ability.Action.Hun.SpecialDash";
const HOLDING_STANCE_TAG_NAME = "CharacterState.AbilityState.Stance.HoldingStanceKey";
const GROUND_TAG_NAME = "CharacterState.Space.Ground";
const TARGET_ACTION_NAME = "IA_Jump";

const SCAN_INTERVAL_MS = 500;
const INPUT_POLL_MS = 16;
const TRIGGER_COOLDOWN_MS = 120;

const UE = require("ue");
const puerts = require("puerts");
const TsHelper = require("Library/TsHelper").default;
const KSL = UE.KismetSystemLibrary;

const cfg = {
    Enabled: true,
};

let scanTimer = null;
let inputTimer = null;
let unsubSettings = null;
let stopped = false;

let cachedPc = null;
let cachedAsc = null;
let cachedSgc = null;
let cachedJumpAction = null;

let tagSpecialDash = null;
let containerSpecialDash = null;
let tagHoldingStance = null;
let tagGround = null;
let keyJumpGamepad = null;
let keyJumpKeyboard = null;

let wasJumpDown = false;
let lastTriggerTime = 0;

const dashBackups = [];
const patchedJumpAims = [];

function ensureTagsAndKeys() {
    if (!tagSpecialDash) {
        tagSpecialDash = TsHelper.constructGameplayTag(SPECIAL_DASH_TAG_NAME);
        containerSpecialDash = UE.BlueprintGameplayTagLibrary.MakeGameplayTagContainerFromTag(tagSpecialDash);
    }
    if (!tagHoldingStance) {
        tagHoldingStance = TsHelper.constructGameplayTag(HOLDING_STANCE_TAG_NAME);
    }
    if (!tagGround) {
        tagGround = TsHelper.constructGameplayTag(GROUND_TAG_NAME);
    }
    if (!keyJumpGamepad) {
        keyJumpGamepad = new UE.Key("Gamepad_FaceButton_Bottom");
    }
    if (!keyJumpKeyboard) {
        keyJumpKeyboard = new UE.Key("SpaceBar");
    }
}

function getTagName(tag) {
    if (!tag) return "";
    try {
        if (tag.TagName !== undefined) return String(tag.TagName);
        return String(tag);
    } catch (_) {
        return "";
    }
}

function describeKey(k) {
    if (k === null || k === undefined) return "null";
    try {
        if (typeof k.GetName === "function") return String(k.GetName());
    } catch (_) {}
    try {
        if (k.TagName !== undefined) return String(k.TagName);
    } catch (_) {}
    return String(k);
}

function isJumpKey(k) {
    const n = describeKey(k);
    return n === TARGET_ACTION_NAME || n === "Input.Jump" || n === "InputTag.Jump" || /(?:^|\.)Jump$/i.test(n);
}

function isTMapLike(obj) {
    return !!(obj && typeof obj.Num === "function" && typeof obj.GetKey === "function" && typeof obj.GetMaxIndex === "function");
}

function isTArrayLike(obj) {
    return !!(obj && typeof obj.Num === "function" && typeof obj.Get === "function" && typeof obj.GetKey !== "function");
}

function getArrayProp(obj, name) {
    try {
        const arr = obj && obj[name];
        if (isTArrayLike(arr)) return arr;
    } catch (_) {}
    return null;
}

function getElemRef(arr, idx) {
    if (typeof arr.GetRef === "function") {
        try {
            const r = arr.GetRef(idx);
            if (r !== undefined && r !== null) return { val: r, isRef: true };
        } catch (_) {}
    }
    return { val: arr.Get(idx), isRef: false };
}

function collectMapEntries(tmap) {
    const out = [];
    if (!isTMapLike(tmap) || tmap.Num() <= 0) return out;
    try {
        const maxIdx = tmap.GetMaxIndex();
        for (let i = 0; i < maxIdx; i++) {
            if (typeof tmap.IsValidIndex === "function" && !tmap.IsValidIndex(i)) continue;
            const k = tmap.GetKey(i);
            out.push([k, tmap.Get(k)]);
        }
    } catch (_) {}
    return out;
}

function triggerMatchesSpecialDash(tr) {
    if (!tr) return false;
    try {
        const tn = getTagName(tr.TriggerTag);
        if (tn === SPECIAL_DASH_TAG_NAME || /SpecialDash/i.test(tn)) return true;
        if (tr.DebugAbility && /SpecialDash/i.test(describeKey(tr.DebugAbility))) return true;
    } catch (_) {}
    return false;
}

function containerHasTag(tagContainer, tagName) {
    try {
        const arr = tagContainer && tagContainer.GameplayTags;
        if (!isTArrayLike(arr)) return false;
        for (let i = 0; i < arr.Num(); i++) {
            if (getTagName(arr.Get(i)) === tagName) return true;
        }
    } catch (_) {}
    return false;
}

function stripSpecialDashFromAim(aim) {
    const arr = getArrayProp(aim, "Bindings");
    if (!arr || arr.Num() === 0) return;

    for (let i = arr.Num() - 1; i >= 0; i--) {
        const itemGot = getElemRef(arr, i);
        const item = itemGot.val;
        if (!item || !item.NormalData) continue;

        let hasAnySD = false;
        for (const slot of ["Actions", "Combos", "InterruptLower"]) {
            const sArr = getArrayProp(item.NormalData, slot);
            if (!sArr) continue;
            for (let k = 0; k < sArr.Num(); k++) {
                if (triggerMatchesSpecialDash(sArr.Get(k))) {
                    hasAnySD = true;
                    break;
                }
            }
            if (hasAnySD) break;
        }
        if (!hasAnySD) continue;

        const backupItem = arr.Get(i);
        let removedTriggers = 0;
        for (const slot of ["Actions", "Combos", "InterruptLower"]) {
            const sArr = getArrayProp(item.NormalData, slot);
            if (!sArr) continue;
            for (let k = sArr.Num() - 1; k >= 0; k--) {
                if (triggerMatchesSpecialDash(sArr.Get(k))) {
                    sArr.RemoveAt(k);
                    removedTriggers++;
                }
            }
        }
        if (!itemGot.isRef) {
            try { arr.Set(i, item); } catch (_) {}
        }

        if (removedTriggers > 0) {
            dashBackups.push({ aim, index: i, backupItem });
        }
    }
}

function patchJumpIgnoredTag(jumpAim) {
    const arr = getArrayProp(jumpAim, "Bindings");
    if (!arr || arr.Num() === 0) return;
    const itemGot = getElemRef(arr, 0);
    const item = itemGot.val;
    if (!item || !item.NormalData) return;
    const actions = getArrayProp(item.NormalData, "Actions");
    if (!actions || actions.Num() === 0) return;

    for (let i = 0; i < actions.Num(); i++) {
        const trGot = getElemRef(actions, i);
        const tr = trGot.val;
        if (!tr || getTagName(tr.TriggerTag) !== "Ability.Action.Hun.Jump") continue;
        if (containerHasTag(tr.IgnoredTags, HOLDING_STANCE_TAG_NAME)) return;

        try {
            const ignRef = puerts.$ref(tr.IgnoredTags);
            UE.BlueprintGameplayTagLibrary.AddGameplayTag(ignRef, tagHoldingStance);
            tr.IgnoredTags = puerts.$unref(ignRef);
            if (!trGot.isRef) { try { actions.Set(i, tr); } catch (_) {} }
            if (!itemGot.isRef) { try { arr.Set(0, item); } catch (_) {} }
            patchedJumpAims.push({ jumpAim, actionIdx: i });
        } catch (_) {}
    }
}

function restoreAllPatches() {
    while (dashBackups.length > 0) {
        const rec = dashBackups.pop();
        try {
            const arr = getArrayProp(rec.aim, "Bindings");
            if (arr && rec.index < arr.Num()) {
                arr.Set(rec.index, rec.backupItem);
            }
        } catch (_) {}
    }
    while (patchedJumpAims.length > 0) {
        const rec = patchedJumpAims.pop();
        try {
            const arr = getArrayProp(rec.jumpAim, "Bindings");
            if (!arr || arr.Num() === 0) continue;
            const itemGot = getElemRef(arr, 0);
            const actions = itemGot.val && itemGot.val.NormalData && getArrayProp(itemGot.val.NormalData, "Actions");
            if (!actions || rec.actionIdx >= actions.Num()) continue;
            const trGot = getElemRef(actions, rec.actionIdx);
            const tr = trGot.val;
            if (tr && tagHoldingStance) {
                const ignRef = puerts.$ref(tr.IgnoredTags);
                UE.BlueprintGameplayTagLibrary.RemoveGameplayTag(ignRef, tagHoldingStance);
                tr.IgnoredTags = puerts.$unref(ignRef);
                if (!trGot.isRef) { try { actions.Set(rec.actionIdx, tr); } catch (_) {} }
                if (!itemGot.isRef) { try { arr.Set(0, itemGot.val); } catch (_) {} }
            }
        } catch (_) {}
    }
}

function getAbilityInputComponent(pawn) {
    if (!pawn) return null;
    try {
        if (UE.AbilityInputComponent) {
            const comp = pawn.GetComponentByClass(UE.AbilityInputComponent.StaticClass());
            if (comp) return comp;
        }
    } catch (_) {}
    try {
        const wc = pawn.GetComponentByClass(UE.CharacterWeaponsComponent.StaticClass());
        if (wc && wc.AbilityInput) return wc.AbilityInput;
    } catch (_) {}
    return null;
}

function isJumpPressedNow(pc, sgc, jumpAction) {
    try {
        if (pc && keyJumpGamepad && pc.IsInputKeyDown(keyJumpGamepad)) return true;
    } catch (_) {}
    try {
        if (pc && keyJumpKeyboard && pc.IsInputKeyDown(keyJumpKeyboard)) return true;
    } catch (_) {}
    if (sgc && jumpAction) {
        try {
            if (typeof sgc.IsHolding === "function" && sgc.IsHolding(jumpAction)) return true;
        } catch (_) {}
    }
    return false;
}

function pollJumpTrigger() {
    if (stopped || !cfg.Enabled) {
        wasJumpDown = false;
        return;
    }
    const pc = cachedPc;
    const asc = cachedAsc;
    if (!pc || !asc || !tagHoldingStance || !containerSpecialDash) return;
    try {
        if (!KSL.IsValid(pc) || !KSL.IsValid(asc)) {
            cachedPc = null;
            cachedAsc = null;
            wasJumpDown = false;
            return;
        }
        if (typeof pc.IsPaused === "function" && pc.IsPaused()) {
            wasJumpDown = false;
            return;
        }
    } catch (_) {
        return;
    }

    const jumpDown = isJumpPressedNow(pc, cachedSgc, cachedJumpAction);
    const justPressed = jumpDown && !wasJumpDown;
    wasJumpDown = jumpDown;

    if (!justPressed) return;

    const now = Date.now();
    if (now - lastTriggerTime < TRIGGER_COOLDOWN_MS) return;

    try {
        if (!asc.HasMatchingGameplayTag(tagHoldingStance)) return;
        if (!asc.HasMatchingGameplayTag(tagGround)) return;
        lastTriggerTime = now;
        asc.TryActivateAbilitiesByTag(containerSpecialDash, true);
    } catch (_) {}
}

function scanTick() {
    if (stopped) return;
    try {
        const gi = puerts.argv.getByName("GameInstance");
        if (!gi) return;
        const pc = UE.GameplayStatics.GetPlayerController(gi, 0);
        if (!pc) return;
        const pawn = UE.GameplayStatics.GetPlayerCharacter(pc, 0);
        if (!pawn) return;

        ensureTagsAndKeys();
        cachedPc = pc;

        const aic = getAbilityInputComponent(pawn);
        if (!aic || !aic.InputBindings || !isTMapLike(aic.InputBindings)) return;
        cachedSgc = aic.SGameInput || null;
        cachedAsc = aic.AbilitySystem || (UE.AbilitySystemBlueprintLibrary ? UE.AbilitySystemBlueprintLibrary.GetAbilitySystemComponent(pawn) : null);

        if (!cfg.Enabled) {
            if (dashBackups.length > 0 || patchedJumpAims.length > 0) {
                restoreAllPatches();
            }
            return;
        }

        const entries = collectMapEntries(aic.InputBindings);
        let jumpAim = null;

        for (const [act, sortedList] of entries) {
            if (!act || !sortedList || !isTArrayLike(sortedList.Bindings)) continue;
            if (isJumpKey(act)) {
                cachedJumpAction = act;
                for (let i = 0; i < sortedList.Bindings.Num(); i++) {
                    const aim = sortedList.Bindings.Get(i);
                    if (aim && !jumpAim) jumpAim = aim;
                }
            } else {
                for (let i = 0; i < sortedList.Bindings.Num(); i++) {
                    const aim = sortedList.Bindings.Get(i);
                    if (aim) stripSpecialDashFromAim(aim);
                }
            }
        }

        if (jumpAim) {
            patchJumpIgnoredTag(jumpAim);
        }
    } catch (_) {}
}

function applySettings(vals) {
    if (!vals) return;
    const prevEnabled = cfg.Enabled;
    if (typeof vals.Enabled === "boolean") cfg.Enabled = vals.Enabled;

    if (prevEnabled !== cfg.Enabled) {
        if (!cfg.Enabled) {
            restoreAllPatches();
        } else {
            try { scanTick(); } catch (_) {}
        }
    }
}

function registerMenu() {
    if (!globalThis.PBZModsMenu || typeof globalThis.PBZModsMenu.register !== "function") return;
    const res = globalThis.PBZModsMenu.register({
        id: MOD_ID,
        title: { en: "Flash Step Remap (Guard + Jump)", "zh-Hans": "瞬身改键（防御+跳跃）" },
        description: {
            en: "Remaps Flash Step (Ghost Step) from Guard + Dodge to Guard + Jump, eliminating accidental triggers when dodging out of guard.",
            "zh-Hans": "将瞬身触发按键从「防御+闪避」改为「按住防御+跳跃」，彻底解决防反/闪避误触瞬身，同时完整保留原版杀气消耗与键鼠/手柄兼容。"
        },
        version: MOD_VERSION,
        store: "saved",
        settings: [
            {
                key: "Enabled",
                type: "toggle",
                label: { en: "Enable Guard + Jump Flash Step", "zh-Hans": "启用防御+跳跃释放瞬身" },
                help: {
                    en: "On: hold Guard and press Jump to Flash Step; Guard + Dodge performs normal Dodge. Off: restores stock Guard + Dodge.",
                    "zh-Hans": "开启：按住防御+跳跃释放瞬身，防御+闪避恢复为普通闪避；关闭：立即恢复原版防御+闪避触发瞬身。"
                },
                default: true,
            },
        ],
    });
    if (res && res.ok && res.settings) {
        applySettings(res.settings.get());
        unsubSettings = res.settings.subscribe(applySettings);
    }
}

registerMenu();
scanTimer = setInterval(scanTick, SCAN_INTERVAL_MS);
inputTimer = setInterval(pollJumpTrigger, INPUT_POLL_MS);

exports.ready = true;
exports.stop = function () {
    stopped = true;
    if (scanTimer) {
        clearInterval(scanTimer);
        scanTimer = null;
    }
    if (inputTimer) {
        clearInterval(inputTimer);
        inputTimer = null;
    }
    restoreAllPatches();
    if (typeof unsubSettings === "function") {
        try { unsubSettings(); } catch (_) {}
        unsubSettings = null;
    }
    try {
        if (globalThis.PBZModsMenu && typeof globalThis.PBZModsMenu.unregister === "function") {
            globalThis.PBZModsMenu.unregister(MOD_ID);
        }
    } catch (_) {}
};
