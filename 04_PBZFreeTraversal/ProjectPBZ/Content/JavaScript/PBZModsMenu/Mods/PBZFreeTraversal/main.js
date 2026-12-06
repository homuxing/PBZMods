"use strict";

// PBZFreeTraversal - 穿行不再消耗穿行符
// 在大地图使用穿行功能传送到已激活的铃铛时，不再检查或扣除穿行符 (Item_Traversing)，
// 即使背包里 0 张穿行符也能自由穿行，同时保留战斗中/剧情锁等原版安全校验。

const MOD_ID = "PBZFreeTraversal";
const MOD_VERSION = "1.0.0";

const TRAVERSAL_ITEM_ID = "Item_Traversing";
const FLOW_SOURCE_CHARM = 0;

const UE = require("ue");
const puerts = require("puerts");
const MapMod = require("UI/Widget/Map");

const cfg = {
    Enabled: true,
    SkipConfirm: false,
    AllowNearBell: true,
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

let inFreeTraversalGateCheck = false;

function installHooks() {
    const proto = MapMod && MapMod.MapInterface && MapMod.MapInterface.prototype;
    if (!proto) {
        throw new Error("MapInterface not found");
    }

    // Prototype-level hook on PBZBackPackSubsystem.GetItemNumInfo (active ONLY during runTeleportGates)
    const bpProto = UE.PBZBackPackSubsystem && UE.PBZBackPackSubsystem.prototype;
    if (bpProto && typeof bpProto.GetItemNumInfo === "function") {
        patchProto(bpProto, "GetItemNumInfo", (orig) => function (itemID, ownedRef, maxRef) {
            const ret = orig.call(this, itemID, ownedRef, maxRef);
            if (inFreeTraversalGateCheck && cfg.Enabled && String(itemID) === TRAVERSAL_ITEM_ID) {
                try {
                    const realOwned = Number(puerts.$unref(ownedRef)) || 0;
                    if (realOwned <= 0) {
                        puerts.$set(ownedRef, 1);
                    }
                } catch (_) {}
            }
            return ret;
        });
    }

    // 1. Bypass only the Item_Traversing (穿行符) count check in runTeleportGates;
    //    keep all native combat/broken-bell/story-lock/flow-critical-section safety gates intact!
    patchProto(proto, "runTeleportGates", (orig) => function (targetBellID) {
        if (!cfg.Enabled) {
            return orig.call(this, targetBellID);
        }

        const origShowTip = this.showTeleportTip;
        let blockedNearBell = false;

        // Optionally allow charm teleport even when standing next to a Bell (UI_Map_36)
        if (cfg.AllowNearBell) {
            this.showTeleportTip = function (textKey) {
                if (String(textKey) === "UI_Map_36") {
                    blockedNearBell = true;
                    return;
                }
                return origShowTip.call(this, textKey);
            };
        }

        let passed = false;
        inFreeTraversalGateCheck = true;
        try {
            passed = orig.call(this, targetBellID);
        } finally {
            inFreeTraversalGateCheck = false;
            this.showTeleportTip = origShowTip;
        }

        if (!passed && blockedNearBell && cfg.AllowNearBell) {
            // Re-verify only the post-nearby-bell checks (targetMapID allowed & story lock)
            try {
                const bellData = UE.BellManager.GetBellData(targetBellID);
                const targetMapID = bellData && bellData.MapID ? String(bellData.MapID).toLowerCase() : "";
                if (!targetMapID || !this.isTeleportAllowed(targetMapID) || this.isTeleportBlockedByStory()) {
                    this.showTeleportTip("UI_Map_31");
                    return false;
                }
                return true;
            } catch (_) {
                return false;
            }
        }
        return passed;
    });

    // 2. Teleport without deducting Item_Traversing (穿行符)
    patchProto(proto, "confirmAndConsumeCharm", (orig) => function (targetBellID) {
        if (!cfg.Enabled) {
            return orig.call(this, targetBellID);
        }

        const doFreeTeleport = () => {
            if (typeof this.isTeleportBlockedByFlowCriticalSection === "function" &&
                this.isTeleportBlockedByFlowCriticalSection(FLOW_SOURCE_CHARM, true)) {
                this.showTeleportTip("UI_Map_39");
                return;
            }
            this.doCharmTeleport(targetBellID);
        };

        if (cfg.SkipConfirm) {
            doFreeTeleport();
            return;
        }

        // Show clean confirmation dialog (0 talismans consumed)
        try {
            const bellData = UE.BellManager.GetBellData(targetBellID);
            let bellName = String(targetBellID);
            try {
                const bm = UE.BellManager;
                if (bellData && bellData.BellName && bellData.BellName.Key) {
                    const t = UE.PBZBlueprintFunctionLibrary.MakeTextByKey(bellData.BellName.Key);
                    if (t) bellName = UE.KismetTextLibrary.Conv_TextToString(t) || bellName;
                }
                void bm;
            } catch (_) {}

            const title = UE.KismetTextLibrary.Conv_StringToText("穿行 / Traversal");
            const msg = UE.KismetTextLibrary.Conv_StringToText("确定穿行至该铃铛吗？");
            const asyncAction = UE.AsyncAction_ShowConfirmation.ShowConfirmationYesNo(this, title, msg);
            if (asyncAction && asyncAction.OnResult) {
                asyncAction.OnResult.Add((result) => {
                    if (result !== UE.ECommonMessagingResult.Confirmed) return;
                    doFreeTeleport();
                });
                asyncAction.Activate();
                return;
            }
        } catch (_) {}

        // Fallback: teleport directly without consuming talisman
        doFreeTeleport();
    });
}

function applySettings(vals) {
    if (!vals) return;
    if (typeof vals.Enabled === "boolean") cfg.Enabled = vals.Enabled;
    if (typeof vals.SkipConfirm === "boolean") cfg.SkipConfirm = vals.SkipConfirm;
    if (typeof vals.AllowNearBell === "boolean") cfg.AllowNearBell = vals.AllowNearBell;
}

function registerMenu() {
    if (!globalThis.PBZModsMenu || typeof globalThis.PBZModsMenu.register !== "function") return;
    const res = globalThis.PBZModsMenu.register({
        id: MOD_ID,
        title: { en: "Free Traversal", "zh-Hans": "免费穿行" },
        description: {
            en: "Use map traversal to any activated Bell without consuming Traversal Talismans (even with 0 in inventory).",
            "zh-Hans": "在大地图使用穿行传送到已激活的铃铛时不再消耗穿行符，背包内无穿行符也可使用。"
        },
        version: MOD_VERSION,
        store: "saved",
        settings: [
            {
                key: "Enabled",
                type: "toggle",
                label: { en: "Enable Free Traversal", "zh-Hans": "启用免费穿行" },
                help: {
                    en: "Do not require or consume Traversal Talismans when fast-traveling from the map.",
                    "zh-Hans": "开启后，地图穿行不再校验或扣除穿行符。"
                },
                default: true,
            },
            {
                key: "SkipConfirm",
                type: "toggle",
                label: { en: "Skip Confirmation Dialog", "zh-Hans": "直接穿行（免确认弹窗）" },
                help: {
                    en: "Teleport immediately when selecting a Bell on the map without showing a confirmation prompt.",
                    "zh-Hans": "开启后，在地图上选中铃铛执行穿行时直接传送，不弹出确认框。"
                },
                default: false,
                enabledWhen: { key: "Enabled", equals: true },
            },
            {
                key: "AllowNearBell",
                type: "toggle",
                label: { en: "Allow Near a Bell", "zh-Hans": "铃铛附近也允许地图穿行" },
                help: {
                    en: "Allow using map traversal even while standing right next to a Bell.",
                    "zh-Hans": "开启后，即使身处铃铛附近也能直接从地图穿行（原版会提示请直接与铃铛交互）。"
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
