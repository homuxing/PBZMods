"use strict";

// PBZFreeReforge - 主武器与影武器回退免消耗逆炼符
// 回退主武器（兵刃逆炼符 Return_Weapon_1）和影武器（影之消退符 Return_ShaqiWeapon_1）时，
// 不需要消耗符纸，背包里 0 张符纸也能自由回退并全额返还升级材料与灵尘。

const MOD_ID = "PBZFreeReforge";
const MOD_VERSION = "1.0.0";

const UE = require("ue");
const puerts = require("puerts");
const TsHelper = require("Library/TsHelper").default;
const UpgradeV1Mod = require("UI/Widget/UpgradeSystemWidget_V1");
const UnifiedDescMod = require("UI/Widget/Foundation/UnifiedTextDesc_Weapon");

const cfg = {
    Enabled: true,
    FreeMainWeapon: true,
    FreeShadowWeapon: true,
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

function isFreeFor(isMain) {
    if (!cfg.Enabled) return false;
    return isMain ? cfg.FreeMainWeapon : cfg.FreeShadowWeapon;
}

function installHooks() {
    const upgProto = UpgradeV1Mod && UpgradeV1Mod.UpgradeSystemWidgetMixin_V1_Interface && UpgradeV1Mod.UpgradeSystemWidgetMixin_V1_Interface.prototype;
    const descProto = UnifiedDescMod && UnifiedDescMod.pbzUnifiedTextDescWeaponInterface && UnifiedDescMod.pbzUnifiedTextDescWeaponInterface.prototype;

    if (!upgProto) throw new Error("UpgradeSystemWidgetMixin_V1_Interface not found");
    if (!descProto) throw new Error("pbzUnifiedTextDescWeaponInterface not found");

    // 1. Allow downgrade hold regardless of talisman count when weapon level > 1
    patchProto(upgProto, "canCurrentItemDowngrade", (orig) => function () {
        if (!cfg.Enabled) return orig.call(this);
        if (!this.FirstTab || !this.W_SystemPanel || !this.W_SystemPanel.ButtonGroup) {
            return orig.call(this);
        }
        const firstTabID = String(this.FirstTab.GetActiveTab() || "").toLowerCase();
        if (firstTabID !== "weapon" && firstTabID !== "shachiweapon") {
            return orig.call(this);
        }
        const isMain = firstTabID === "weapon";
        if (!isFreeFor(isMain)) return orig.call(this);

        const btn = this.W_SystemPanel.ButtonGroup.GetSelectedButtonBase();
        if (!btn) return false;
        const item = this.getItemFromButton(btn);
        if (!item) return false;
        const backpack = TsHelper.getWorldSubsystem(this, UE.PBZBackPackSubsystem.StaticClass());
        if (!backpack) return false;
        return backpack.GetWeaponLevel(item, isMain) > 1;
    });

    // 2. Skip talisman cost check & deduction in executeDowngrade, while preserving tutorial & full material/dust refund
    patchProto(upgProto, "executeDowngrade", (orig) => function (weaponId, isMain, backpackSubsystem) {
        if (!isFreeFor(!!isMain)) {
            return orig.call(this, weaponId, isMain, backpackSubsystem);
        }
        if (typeof this.isTutorialFreeStep === "function" && this.isTutorialFreeStep()) {
            return orig.call(this, weaponId, isMain, backpackSubsystem);
        }
        const curLevel = backpackSubsystem.GetWeaponLevel(weaponId, isMain);
        if (curLevel <= 1) return false;

        const matRef = puerts.$ref();
        const dustRef = puerts.$ref();
        backpackSubsystem.ResetWeaponToLevel(weaponId, isMain, 1, matRef, dustRef);
        const mats = puerts.$unref(matRef);
        const dust = puerts.$unref(dustRef);
        if (mats) {
            for (const [matID, num] of mats) {
                if (num > 0) {
                    backpackSubsystem.AddPropsToBackPack(num, matID, false);
                    backpackSubsystem.UpdateProps.Broadcast(matID, true, num);
                }
            }
        }
        if (dust > 0) {
            TsHelper.changeDust(this, dust, true);
        }
        this.UIGameplayLogicComponent.ReCheckItemUpgradeState(backpackSubsystem);
        this.refreshTabRedDots();
        return true;
    });

    // 3. Always skip the Lv.10/20/30 "breakthrough will require talisman to revert" warning dialog when free reforge is active
    //    (covers both single-level upgrade via isBreakthroughUpgrade and one-click Max Upgrade via showBreakthroughConfirm)
    patchProto(upgProto, "isBreakthroughUpgrade", (orig) => function (item, isMain, backpackSubsystem) {
        if (isFreeFor(!!isMain)) {
            return false;
        }
        return orig.call(this, item, isMain, backpackSubsystem);
    });

    patchProto(upgProto, "showBreakthroughConfirm", (orig) => function (item, isMain, backpackSubsystem, onConfirmed, onCancelled, targetLevel) {
        if (isFreeFor(!!isMain)) {
            return false;
        }
        return orig.call(this, item, isMain, backpackSubsystem, onConfirmed, onCancelled, targetLevel);
    });

    // 4. Display native free-downgrade UI state (fuCost = 0 -> "UI_Upgrade_48") on main weapon downgrade page
    patchProto(descProto, "initMainWeapon_Downgrade", (orig) => function (
        weaponID, weaponLevel, isZhuHun, backpackSubsystem, fuItemID, fuCost, fuOwned,
        downgradeTipKey, downgradeNotEnoughTipKey, bTutorialZeroRefund, preserveHold, playMaterialEntryAnimation
    ) {
        const effectiveCost = isFreeFor(true) ? 0 : fuCost;
        return orig.call(
            this, weaponID, weaponLevel, isZhuHun, backpackSubsystem, fuItemID, effectiveCost, fuOwned,
            downgradeTipKey, downgradeNotEnoughTipKey, bTutorialZeroRefund, preserveHold, playMaterialEntryAnimation
        );
    });

    // 5. Display native free-downgrade UI state (fuCost = 0 -> "UI_Upgrade_48") on shadow weapon downgrade page
    patchProto(descProto, "initShaChiWeapon_Downgrade", (orig) => function (
        weaponID, weaponLevel, isZhuHun, backpackSubsystem, fuItemID, fuCost, fuOwned,
        downgradeTipKey, downgradeNotEnoughTipKey, bTutorialZeroRefund, preserveHold, playMaterialEntryAnimation
    ) {
        const effectiveCost = isFreeFor(false) ? 0 : fuCost;
        return orig.call(
            this, weaponID, weaponLevel, isZhuHun, backpackSubsystem, fuItemID, effectiveCost, fuOwned,
            downgradeTipKey, downgradeNotEnoughTipKey, bTutorialZeroRefund, preserveHold, playMaterialEntryAnimation
        );
    });

    // 6. Also zero out fuCost in configureDowngradeHoldButton (called at end of downgrade enter animation)
    patchProto(descProto, "configureDowngradeHoldButton", (orig) => function (
        weaponLevel, fuCost, fuOwned, downgradeTipKey, downgradeNotEnoughTipKey, preserveHold
    ) {
        const isMain = downgradeTipKey === "UI_Upgrade_39";
        const effectiveCost = isFreeFor(isMain) ? 0 : fuCost;
        return orig.call(
            this, weaponLevel, effectiveCost, fuOwned, downgradeTipKey, downgradeNotEnoughTipKey, preserveHold
        );
    });
}

function applySettings(vals) {
    if (!vals) return;
    if (typeof vals.Enabled === "boolean") cfg.Enabled = vals.Enabled;
    if (typeof vals.FreeMainWeapon === "boolean") cfg.FreeMainWeapon = vals.FreeMainWeapon;
    if (typeof vals.FreeShadowWeapon === "boolean") cfg.FreeShadowWeapon = vals.FreeShadowWeapon;
}

function registerMenu() {
    if (!globalThis.PBZModsMenu || typeof globalThis.PBZModsMenu.register !== "function") return;
    const res = globalThis.PBZModsMenu.register({
        id: MOD_ID,
        title: { en: "Free Weapon Reforge", "zh-Hans": "免费武器回退" },
        description: {
            en: "Revert Main Weapons and Phantom Edges (Shadow Weapons) back to Lv.1 without consuming Reforge Talismans.",
            "zh-Hans": "回退主武器与影武器（杀气武装）时不再消耗兵刃逆炼符与影之消退符，无符也可免费回退并全额返还材料。"
        },
        version: MOD_VERSION,
        store: "saved",
        settings: [
            {
                key: "Enabled",
                type: "toggle",
                label: { en: "Enable Free Reforge", "zh-Hans": "启用免费回退" },
                help: {
                    en: "Remove talisman costs when reverting upgraded weapons.",
                    "zh-Hans": "开启后，武器等级回退不再检查或扣除逆炼符/消退符。"
                },
                default: true,
            },
            {
                key: "FreeMainWeapon",
                type: "toggle",
                label: { en: "Free Main Weapon Reforge", "zh-Hans": "主武器免兵刃逆炼符" },
                help: {
                    en: "Revert Main Weapons of any level without consuming Weapon Reforge Talismans.",
                    "zh-Hans": "开启后，任意等级的主武器回退均不消耗兵刃逆炼符。"
                },
                default: true,
                enabledWhen: { key: "Enabled", equals: true },
            },
            {
                key: "FreeShadowWeapon",
                type: "toggle",
                label: { en: "Free Shadow Weapon Reforge", "zh-Hans": "影武器免影之消退符" },
                help: {
                    en: "Revert Phantom Edges (Shadow Weapons) of any level without consuming Shadow Reforge Talismans.",
                    "zh-Hans": "开启后，任意等级的影武器（杀气武装）回退均不消耗影之消退符。"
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
