"use strict";

// PBZSnapSoulRevert - 铸魂回退
// 在铸魂界面按手柄 Y (Gamepad_FaceButton_Top) 或键盘 T（与原版 EnterUpgradeDowngrade 同键）
// 将当前选中的已铸魂主武器或影武器回退至铸魂前状态，并全额返还铸魂材料与灵尘。

const MOD_ID = "PBZSnapSoulRevert";
const MOD_VERSION = "1.0.0";

const UE = require("ue");
const puerts = require("puerts");
const TsHelper = require("Library/TsHelper").default;
const UIHelper = require("Library/UIHelper").default;
const UpgradeV1Mod = require("UI/Widget/UpgradeSystemWidget_V1");

const cfg = {
    Enabled: true,
    ShowToast: true,
};

let unsubSettings = null;
const patches = [];

function patchProto(proto, methodName, makeWrapper) {
    if (!proto || typeof proto[methodName] !== "function") return false;
    const orig = proto[methodName];
    const wrapped = makeWrapper(orig);
    proto[methodName] = wrapped;
    patches.push({ proto, methodName, orig, wrapped });
    return true;
}

function unpatchAll() {
    while (patches.length > 0) {
        const p = patches.pop();
        try {
            if (p.proto[p.methodName] === p.wrapped) {
                p.proto[p.methodName] = p.orig;
            }
        } catch (_) {}
    }
}

function toast(zh, en) {
    if (!cfg.ShowToast) return;
    try {
        if (globalThis.PBZModsMenu && typeof globalThis.PBZModsMenu.toast === "function") {
            globalThis.PBZModsMenu.toast({ en, "zh-Hans": zh });
        }
    } catch (_) {}
}

function getSelectedWeaponContext(widget) {
    if (!widget || !widget.FirstTab || !widget.W_SystemPanel || !widget.W_SystemPanel.ButtonGroup) {
        return null;
    }
    const firstTabID = String(widget.FirstTab.GetActiveTab() || "").toLowerCase();
    if (firstTabID !== "weapon" && firstTabID !== "shachiweapon") {
        return null;
    }
    const isMain = firstTabID === "weapon";
    const btn = widget.W_SystemPanel.ButtonGroup.GetSelectedButtonBase();
    if (!btn) return null;
    const weaponId = widget.getItemFromButton(btn);
    if (!weaponId || weaponId === "None") return null;
    const backpack = TsHelper.getWorldSubsystem(widget, UE.PBZBackPackSubsystem.StaticClass());
    if (!backpack) return null;
    const info = isMain ? backpack.MainWeaponInfos.Get(weaponId) : backpack.ShaqiWeaponInfos.Get(weaponId);
    if (!info) return null;
    return { isMain, btn, weaponId, backpack, info };
}

function removeSnapSoulEffectsAndTags(widget, weaponData, snapSoulData) {
    try {
        const pawn = UE.PBZBlueprintFunctionLibrary.GetPBZLocalCharacter(widget);
        if (!pawn) return;
        const asc = UE.AbilitySystemBlueprintLibrary.GetAbilitySystemComponent(pawn);
        if (!asc) return;

        const removeSoftGE = (softRef) => {
            if (!softRef) return;
            try {
                if (UE.KismetSystemLibrary.IsValidSoftClassReference(softRef)) {
                    const geClass = UE.KismetSystemLibrary.Conv_SoftClassReferenceToClass(softRef);
                    if (geClass) asc.RemoveActiveGameplayEffectBySourceEffect(geClass, asc, -1);
                }
            } catch (_) {}
        };

        const scanGEContainer = (container) => {
            if (!container) return;
            try {
                if (typeof container.Num === "function") {
                    for (let i = 0; i < container.Num(); i++) {
                        const item = container.Get(i);
                        if (!item) continue;
                        if (item.SoftClassPtr) removeSoftGE(item.SoftClassPtr);
                        else if (item.GameplayEffectClass) asc.RemoveActiveGameplayEffectBySourceEffect(item.GameplayEffectClass, asc, -1);
                    }
                }
            } catch (_) {}
            try {
                for (const [, val] of container) {
                    if (!val) continue;
                    if (val.SoftClassPtr) removeSoftGE(val.SoftClassPtr);
                    else if (val.GameplayEffectClass) asc.RemoveActiveGameplayEffectBySourceEffect(val.GameplayEffectClass, asc, -1);
                    else if (typeof val.GetClass === "function") asc.RemoveActiveGameplayEffectBySourceEffect(val, asc, -1);
                }
            } catch (_) {}
        };

        if (weaponData && weaponData.DefaultSnapSoulGEData) {
            scanGEContainer(weaponData.DefaultSnapSoulGEData);
        }
        if (snapSoulData) {
            scanGEContainer(snapSoulData.GameplayEffectDatas);
            scanGEContainer(snapSoulData.PersistentGEDatas);
        }
    } catch (_) {}
}

function refreshEquippedWeaponIfNeeded(widget, backpack, weaponId, isMain) {
    try {
        if (!UIHelper.IsEquipWeapon(weaponId, backpack, isMain)) return;
        const slotIdx = UIHelper.getWeaponEquipIndex(weaponId, backpack, isMain);
        if (isMain) {
            if (typeof backpack.InitWeaponAttribute === "function") backpack.InitWeaponAttribute();
            if (typeof backpack.InitMainWeaponBuff === "function") backpack.InitMainWeaponBuff();
            if (slotIdx >= 0 && typeof backpack.ReplaceWeaponByIndex === "function") {
                try {
                    const tempOther = (slotIdx === 0 && backpack.MainWeapons.Num() > 1) ? backpack.MainWeapons.Get(1) : null;
                    // Re-trigger weapon config load cleanly if possible
                    backpack.ReplaceWeaponByIndex(slotIdx, weaponId);
                    void tempOther;
                } catch (_) {}
            }
        } else {
            if (typeof backpack.InitShaChiWeaponAttribute === "function") backpack.InitShaChiWeaponAttribute();
            if (slotIdx >= 0 && typeof backpack.ReplaceShaChiWeaponByIndex === "function") {
                try { backpack.ReplaceShaChiWeaponByIndex(slotIdx, weaponId); } catch (_) {}
            }
        }
    } catch (_) {}
}

function executeSnapSoulRevert(widget, ctx) {
    const { isMain, btn, weaponId, backpack, info } = ctx;
    if (!info.bAlreadySnapSoul) return false;

    const weaponData = isMain
        ? backpack.GetMainWeaponTableData(weaponId)
        : backpack.GetShaqiWeaponTableData(weaponId);
    const snapSoulData = weaponData
        ? (isMain ? weaponData.WeaponSnapSoulData : weaponData.ShaChiWeaponSnapSoulData)
        : null;

    // 1. Revert SnapSoul state on the weapon's live UObject
    info.bAlreadySnapSoul = false;
    try {
        if ("SnapSoulCycle" in info && typeof info.SnapSoulCycle === "number") {
            info.SnapSoulCycle = 0;
        }
        if ("bDirty" in info && typeof info.bDirty === "boolean") {
            info.bDirty = true;
        }
    } catch (_) {}

    // 2. Refund SnapSoul materials
    let refundedMatCount = 0;
    try {
        if (snapSoulData && snapSoulData.Materials) {
            for (const [matID, num] of snapSoulData.Materials) {
                if (num > 0) {
                    backpack.AddPropsToBackPack(num, matID, false);
                    backpack.UpdateProps.Broadcast(matID, true, num);
                    refundedMatCount += num;
                }
            }
        }
    } catch (e) {
        console.warn("[PBZSnapSoulRevert] refund materials error: " + e);
    }

    // 3. Refund SnapSoul dust (always enabled)
    let refundedDust = 0;
    try {
        const dust = (snapSoulData && Number(snapSoulData.ConsumeDust)) || 0;
        if (dust > 0) {
            TsHelper.changeDust(widget, dust, true);
            refundedDust = dust;
        }
    } catch (e) {
        console.warn("[PBZSnapSoulRevert] refund dust error: " + e);
    }

    // 4. Clean up active SnapSoul GameplayEffects & refresh equipped weapon
    removeSnapSoulEffectsAndTags(widget, weaponData, snapSoulData);
    refreshEquippedWeaponIfNeeded(widget, backpack, weaponId, isMain);

    // 5. Refresh upgrade logic & UI visuals cleanly
    try {
        widget.GetLogicComponent();
        widget.UIGameplayLogicComponent.ReCheckItemUpgradeState(backpack);
        widget.refreshTabRedDots();
    } catch (_) {}

    try {
        const level = isMain ? info.WeaponLevel : info.ShaChiWeaponLevel;
        if (btn && typeof btn["Init Level"] === "function") {
            btn["Init Level"](level, false);
        }
        if (btn && typeof btn.DoSelectedApperanace === "function") {
            btn.DoSelectedApperanace(true);
        }
        if (typeof widget.PanelSlotInitLambda === "function" && btn) {
            widget.PanelSlotInitLambda(btn, weaponId);
        }
    } catch (_) {}

    try {
        if (typeof widget.playSwitchToRevertSound === "function") {
            widget.playSwitchToRevertSound();
        }
    } catch (_) {}

    try {
        widget.zhuHunWipeFadeContextId = undefined;
        if (isMain) {
            widget.OnSelectedMainWeapon(btn, true, false, false);
        } else {
            widget.OnSelectedShaChiWeapon(btn, true, false, false);
        }
    } catch (e) {
        console.warn("[PBZSnapSoulRevert] UI refresh error: " + e);
    }

    const zhMsg = refundedDust > 0
        ? `铸魂已回退，返还材料 ${refundedMatCount} 份与灵尘 ${refundedDust}`
        : `铸魂已回退，返还材料 ${refundedMatCount} 份`;
    const enMsg = refundedDust > 0
        ? `Soulforge reverted: refunded ${refundedMatCount} material(s) & ${refundedDust} dust`
        : `Soulforge reverted: refunded ${refundedMatCount} material(s)`;
    toast(zhMsg, enMsg);
    return true;
}

function triggerSnapSoulRevert(widget) {
    if (!cfg.Enabled) return;
    if (!widget.isZhuHunState || !widget.isZhuHunState()) return;
    if (widget.bIsDowngradeExitTransition || widget.maxUpgradeTransitionActive || widget.bIsInCompleteHold || widget.bIsUpgradeSuccessAnimationPlaying) {
        return;
    }
    if (typeof widget.isUpgradeTutorialEnterInputLocked === "function" && widget.isUpgradeTutorialEnterInputLocked()) {
        return;
    }

    const ctx = getSelectedWeaponContext(widget);
    if (!ctx || !ctx.info.bAlreadySnapSoul) return;

    try {
        const title = UE.KismetTextLibrary.Conv_StringToText("铸魂回退");
        const body = UE.KismetTextLibrary.Conv_StringToText("确定将该武器回退至铸魂前状态并返还铸魂材料与灵尘吗？");
        const asyncAction = UE.AsyncAction_ShowConfirmation.ShowConfirmationYesNo(widget, title, body);
        if (asyncAction && asyncAction.OnResult) {
            asyncAction.OnResult.Add((result) => {
                if (result !== UE.ECommonMessagingResult.Confirmed) return;
                const latest = getSelectedWeaponContext(widget);
                if (latest && latest.weaponId === ctx.weaponId && latest.info.bAlreadySnapSoul) {
                    executeSnapSoulRevert(widget, latest);
                }
            });
            asyncAction.Activate();
            return;
        }
    } catch (_) {}

    // Fallback if confirmation dialog API unavailable
    executeSnapSoulRevert(widget, ctx);
}

function installHooks() {
    const proto = UpgradeV1Mod && UpgradeV1Mod.UpgradeSystemWidgetMixin_V1_Interface && UpgradeV1Mod.UpgradeSystemWidgetMixin_V1_Interface.prototype;
    if (!proto) {
        throw new Error("UpgradeSystemWidgetMixin_V1_Interface not found");
    }

    // 1. Keep EnterUpgradeDowngrade (Gamepad Y / Keyboard T) bound in ZhuHun state when selected weapon is SnapSouled
    patchProto(proto, "refreshDowngradeKeyBinding", (orig) => function (weaponLevel) {
        if (cfg.Enabled && this.isZhuHunState && this.isZhuHunState() && !this.isDowngradeState()) {
            const ctx = getSelectedWeaponContext(this);
            const canRevertSnapSoul = !!(ctx && ctx.info && ctx.info.bAlreadySnapSoul);
            if (canRevertSnapSoul) {
                if (!this.bIsDowngradeKeyBound) {
                    this.bindDowngradeKey();
                }
            } else if (this.bIsDowngradeKeyBound) {
                this.unbindDowngradeKey();
            }
            return;
        }
        return orig.call(this, weaponLevel);
    });

    // 2. Intercept EnterUpgradeDowngrade (Gamepad Y / Keyboard T) press while in ZhuHun state
    patchProto(proto, "bindDowngradeKey", (orig) => function () {
        if (this.bIsDowngradeKeyBound) return;
        this.BindKey(
            UIHelper.MakePBZInputDataTableHandle("EnterUpgradeDowngrade"),
            true,
            puerts.toDelegate(this, () => {
                if (typeof this.isUpgradeTutorialEnterInputLocked === "function" && this.isUpgradeTutorialEnterInputLocked()) {
                    return;
                }
                if (cfg.Enabled && this.isZhuHunState && this.isZhuHunState()) {
                    triggerSnapSoulRevert(this);
                    return;
                }
                if (this.isDowngradeState()) {
                    this.quitDowngradeState(false, false, true);
                } else {
                    this.enterDowngradeState();
                }
            }),
            UE.EInputEvent.IE_Pressed
        );
        this.bIsDowngradeKeyBound = true;
    });

    // 3. Ensure key binding state updates cleanly when leaving ZhuHun state
    patchProto(proto, "quitZhuHunState", (orig) => function () {
        const res = orig.apply(this, arguments);
        try {
            const ctx = getSelectedWeaponContext(this);
            const lv = ctx ? (ctx.isMain ? ctx.info.WeaponLevel : ctx.info.ShaChiWeaponLevel) : 1;
            if (typeof this.refreshDowngradeKeyBinding === "function") {
                this.refreshDowngradeKeyBinding(lv);
            }
        } catch (_) {}
        return res;
    });
}

function applySettings(vals) {
    if (!vals) return;
    if (typeof vals.Enabled === "boolean") cfg.Enabled = vals.Enabled;
    if (typeof vals.ShowToast === "boolean") cfg.ShowToast = vals.ShowToast;
}

function registerMenu() {
    if (!globalThis.PBZModsMenu || typeof globalThis.PBZModsMenu.register !== "function") return;
    const res = globalThis.PBZModsMenu.register({
        id: MOD_ID,
        title: { en: "Soulforge Revert", "zh-Hans": "铸魂回退" },
        description: {
            en: "Press Y (Gamepad) or T (Keyboard) in the Soulforge screen to revert a Soulforged weapon and refund its materials and dust.",
            "zh-Hans": "在铸魂界面选中已铸魂的主武器或影武器，按手柄 Y 或键盘 T 弹出确认框，确认后回退至铸魂前状态并全额返还材料与灵尘。"
        },
        version: MOD_VERSION,
        store: "saved",
        settings: [
            {
                key: "Enabled",
                type: "toggle",
                label: { en: "Enable Soulforge Revert", "zh-Hans": "启用铸魂回退" },
                help: {
                    en: "Allow pressing Y (gamepad) or T (keyboard) in the Soulforge screen to revert Soulforged weapons.",
                    "zh-Hans": "开启后，在铸魂界面按手柄 Y 或键盘 T 可将已铸魂的武器回退到铸魂前状态并返还材料与灵尘。"
                },
                default: true,
            },
            {
                key: "ShowToast",
                type: "toggle",
                label: { en: "Show Revert Notification", "zh-Hans": "显示回退提示" },
                help: {
                    en: "Display an on-screen toast message showing refunded materials and dust after reverting.",
                    "zh-Hans": "铸魂回退成功后，在屏幕上方显示返还材料与灵尘数量的提示。"
                },
                default: true,
                enabledWhen: { key: "Enabled", equals: true },
            },
        ],
    });
    if (res && res.ok && res.settings) {
        applySettings(res.settings.get());
        unsubSettings = res.settings.subscribe(applySettings);
    }
}

installHooks();
registerMenu();

exports.ready = true;
exports.stop = function () {
    unpatchAll();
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
