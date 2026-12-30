//! Device-only offline lightweight semantic recall index (Layer 3).
//! Indexes structural schema metadata only — never reads or stores table row data,
//! credentials, search queries, or SQL literals.

use std::{
    collections::{BTreeSet, HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{
        Arc, OnceLock,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use schema_model::{DatabaseSnapshot, ObjectKey, TableDefinition};
use semantic_model::knowledge::{KnowledgeStatus, owning_table};
use serde::{Deserialize, Serialize};
use snapshot_store::LocalSnapshotStore;
use sqlx::SqlitePool;
use tauri::{Emitter, State};
use tokio::sync::{Mutex, MutexGuard, RwLock};
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

use crate::{
    AppState,
    local_adaptation::{database_scope, sha256},
    local_semantic_neural::LazyNeuralEmbedder,
    local_semantic_pack::{
        InstalledPack, PACKS_DIR_NAME, PackDownloadState, STATUS_CHANGED_EVENT, SemanticPackBundle,
        SemanticPackSource, SemanticPackState, is_uninstalled_marked, load_installed_pack,
        packs_storage_bytes, remove_active_pack_files, remove_all_pack_storage,
        remove_uninstalled_marker, write_uninstalled_marker,
    },
    local_sqlite_cache::{self, sidecar_path},
};

pub(crate) const BUILTIN_MODEL_ID: &str = "bilingual-hybrid-v1";
pub(crate) const BUILTIN_DIMENSIONS: usize = 128;

const DB_FILENAME: &str = "local-semantic-index.sqlite3";
const CACHE_SCHEMA: &str = include_str!("local_semantic_index.sql");
const MAX_INDEXED_COLUMNS: usize = 24;
const MAX_STORED_TERMS: usize = 128;
const MAX_QUERY_CHARS: usize = 256;
const DEFAULT_SEARCH_LIMIT: usize = 12;
const MAX_SEARCH_LIMIT: usize = 100;
const SEARCH_TIMEOUT: Duration = Duration::from_millis(15);
const NEURAL_SEARCH_TIMEOUT: Duration = Duration::from_millis(35);
const RRF_K: f64 = 60.0;
const COSINE_THRESHOLD: f32 = 0.22;
const NEURAL_COSINE_THRESHOLD: f32 = 0.42;
const CONCEPT_OVERLAP_MIN_COSINE: f32 = 0.05;
const BM25_FALLBACK_THRESHOLD: f64 = 2.0;
const BM25_FALLBACK_MIN_COSINE: f32 = 0.12;
const ENABLED_BIT: u64 = 1;
const GENERATION_STEP: u64 = 1 << 1;

const fn pack_state(enabled: bool, generation: u64) -> u64 {
    (generation << 1) | (enabled as u64)
}

const fn unpack_generation(raw: u64) -> Option<u64> {
    if (raw & ENABLED_BIT) != 0 {
        Some(raw >> 1)
    } else {
        None
    }
}

fn table_key_json(key: &ObjectKey) -> Option<String> {
    serde_json::to_string(&[&key.schema, &key.name]).ok()
}

/// Pluggable offline text embedder interface.
/// External ONNX / `CoreML` model packs can implement this trait without
/// changing indexing, persistence, or hybrid recall logic.
pub(crate) trait SemanticEmbedder: Send + Sync {
    fn model_id(&self) -> &str;
    fn dimensions(&self) -> usize;
    fn embed(&self, text: &str) -> Vec<f32>;
}

/// Deterministic, 100% offline 128-dim L2-normalized bilingual concept + subword embedder.
#[cfg_attr(not(test), allow(dead_code))]
#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct BilingualLocalEmbedder;

impl SemanticEmbedder for BilingualLocalEmbedder {
    fn model_id(&self) -> &str {
        BUILTIN_MODEL_ID
    }

    fn dimensions(&self) -> usize {
        BUILTIN_DIMENSIONS
    }

    fn embed(&self, text: &str) -> Vec<f32> {
        embed_with_lexicon(text, &ConceptLexicon::builtin())
    }
}

fn embed_with_lexicon(text: &str, lexicon: &ConceptLexicon) -> Vec<f32> {
    let features = extract_features_with_lexicon(text, lexicon);
    let mut vec = vec![0.0_f32; BUILTIN_DIMENSIONS];

    for (concept, count) in &features.concepts {
        let weight = 3.5 * (1.0 + f32::from(*count).ln());
        project_signed(&mut vec, b'C', concept.as_bytes(), weight, 4);
    }
    for (term, count) in &features.lexical_terms {
        let weight = 1.6 * (1.0 + f32::from(*count).ln());
        project_signed(&mut vec, b'T', term.as_bytes(), weight, 2);
    }
    for (ngram, count) in &features.subwords {
        let weight = 0.55 * (1.0 + f32::from(*count).ln());
        project_signed(&mut vec, b'G', ngram.as_bytes(), weight, 1);
    }

    l2_normalize(&mut vec);
    vec
}

struct ConceptCluster {
    id: &'static str,
    zh: &'static [&'static str],
    en: &'static [&'static str],
}

/// 48 bilingual business & database concept clusters for zero-download cold-start recall.
const CONCEPT_CLUSTERS: &[ConceptCluster] = &[
    ConceptCluster {
        id: "influencer",
        zh: &[
            "达人",
            "网红",
            "博主",
            "主播",
            "红人",
            "创作者",
            "带货",
            "星图",
            "团长",
            "分销员",
            "合作达人",
        ],
        en: &[
            "influencer",
            "kol",
            "koc",
            "creator",
            "blogger",
            "streamer",
            "host",
            "talent",
            "affiliate",
            "ambassador",
            "anchor",
        ],
    },
    ConceptCluster {
        id: "product",
        zh: &[
            "商品",
            "货品",
            "产品",
            "单品",
            "货盘",
            "好物",
            "选品",
            "标品",
            "品项",
            "商品库",
            "物料",
        ],
        en: &[
            "goods",
            "good",
            "product",
            "prod",
            "sku",
            "spu",
            "item",
            "merchandise",
            "commodity",
            "catalog",
            "catalogue",
            "offering",
        ],
    },
    ConceptCluster {
        id: "ticket",
        zh: &[
            "客诉",
            "投诉",
            "工单",
            "售后",
            "客服",
            "报修",
            "反馈",
            "维权",
            "申诉",
            "纠纷",
            "仲裁",
            "咨询单",
        ],
        en: &[
            "ticket",
            "complaint",
            "support",
            "aftersale",
            "after_sale",
            "cs",
            "case",
            "dispute",
            "appeal",
            "helpdesk",
            "service_desk",
            "feedback",
            "claim",
        ],
    },
    ConceptCluster {
        id: "payout",
        zh: &[
            "提现",
            "打款",
            "结算",
            "出款",
            "拨款",
            "放款",
            "代付",
            "提款",
            "结算单",
            "清算",
        ],
        en: &[
            "payout",
            "withdraw",
            "withdrawal",
            "settlement",
            "settle",
            "disbursement",
            "disburse",
            "remittance",
            "cashout",
            "clearing",
            "transfer_out",
        ],
    },
    ConceptCluster {
        id: "revenue",
        zh: &[
            "营收",
            "收入",
            "流水",
            "交易额",
            "成交额",
            "销售额",
            "业绩",
            "产值",
            "毛利",
            "净利",
            "创收",
            "账面收入",
        ],
        en: &[
            "revenue", "gmv", "turnover", "billing", "income", "earning", "earnings", "sales",
            "sale", "gross", "profit", "margin", "proceeds", "arr", "mrr",
        ],
    },
    ConceptCluster {
        id: "fulfillment",
        zh: &[
            "履约", "发货", "签收", "物流", "配送", "快递", "运单", "承运", "揽收", "派送", "托运",
            "出货", "转运",
        ],
        en: &[
            "fulfillment",
            "fulfill",
            "shipment",
            "ship",
            "shipping",
            "delivery",
            "deliver",
            "logistics",
            "logistic",
            "waybill",
            "express",
            "courier",
            "dispatch",
            "freight",
            "parcel",
            "tracking",
            "carrier",
        ],
    },
    ConceptCluster {
        id: "retention",
        zh: &[
            "留存", "活跃", "复购", "回访", "粘性", "日活", "月活", "周活", "流失", "召回", "拉活",
            "次留",
        ],
        en: &[
            "retention",
            "retain",
            "dau",
            "mau",
            "wau",
            "active",
            "activity",
            "churn",
            "cohort",
            "engagement",
            "engage",
            "repurchase",
            "stickiness",
            "reactivation",
        ],
    },
    ConceptCluster {
        id: "conversion",
        zh: &[
            "转化",
            "漏斗",
            "成交率",
            "点击率",
            "曝光",
            "归因",
            "引流",
            "获客",
            "拉新",
            "转化率",
        ],
        en: &[
            "conversion",
            "convert",
            "funnel",
            "ctr",
            "cvr",
            "impression",
            "click",
            "attribution",
            "acquisition",
            "acquire",
            "onboarding",
            "lead",
            "leads",
            "signup",
        ],
    },
    ConceptCluster {
        id: "risk",
        zh: &[
            "风控",
            "反作弊",
            "黑名单",
            "欺诈",
            "风险",
            "拦截",
            "作弊",
            "灰产",
            "异常检测",
            "违规",
            "处罚",
            "封禁",
            "安全策略",
        ],
        en: &[
            "risk",
            "fraud",
            "blacklist",
            "blocklist",
            "antifraud",
            "abuse",
            "ban",
            "banned",
            "penalty",
            "violation",
            "sanction",
            "suspicious",
            "anomaly",
            "threat",
            "security",
            "compliance",
        ],
    },
    ConceptCluster {
        id: "commission",
        zh: &[
            "佣金",
            "分润",
            "返利",
            "提成",
            "抽佣",
            "抽成",
            "分成",
            "返佣",
            "推广费",
            "服务费",
        ],
        en: &[
            "commission",
            "rebate",
            "split",
            "kickback",
            "royalty",
            "incentive",
            "referral",
            "rake",
            "brokerage",
            "fee_split",
            "reward",
        ],
    },
    ConceptCluster {
        id: "campaign",
        zh: &[
            "营销", "活动", "投放", "广告", "促销", "推广", "大促", "种草", "买量", "素材", "计划",
            "创意",
        ],
        en: &[
            "campaign",
            "promotion",
            "promo",
            "marketing",
            "mkt",
            "ad",
            "ads",
            "advert",
            "advertising",
            "media",
            "creative",
            "bidding",
            "bid",
            "placement",
            "event",
            "launch",
        ],
    },
    ConceptCluster {
        id: "subscription",
        zh: &[
            "订阅", "续费", "会员", "套餐", "权益", "年卡", "月卡", "包月", "续约", "等级",
        ],
        en: &[
            "subscription",
            "subscribe",
            "sub",
            "renewal",
            "renew",
            "member",
            "membership",
            "vip",
            "tier",
            "plan",
            "entitlement",
            "benefit",
            "privilege",
            "loyalty",
        ],
    },
    ConceptCluster {
        id: "procurement",
        zh: &[
            "采购",
            "进货",
            "采买",
            "寻源",
            "招标",
            "询价",
            "采购单",
            "补货",
        ],
        en: &[
            "procurement",
            "procure",
            "purchase",
            "purchasing",
            "po",
            "sourcing",
            "rfq",
            "tender",
            "replenish",
            "replenishment",
            "restock",
            "purchase_order",
        ],
    },
    ConceptCluster {
        id: "supplier",
        zh: &[
            "供应商",
            "供货商",
            "厂商",
            "商家",
            "店铺",
            "商户",
            "卖家",
            "品牌方",
            "合作方",
            "代理商",
        ],
        en: &[
            "supplier",
            "vendor",
            "merchant",
            "seller",
            "provider",
            "manufacturer",
            "partner",
            "dealer",
            "distributor",
            "shop",
        ],
    },
    ConceptCluster {
        id: "inventory",
        zh: &[
            "库存", "入库", "出库", "仓储", "仓库", "盘点", "调拨", "库位", "现货", "备货", "缺货",
            "滞销",
        ],
        en: &[
            "inventory",
            "stock",
            "warehouse",
            "wh",
            "inbound",
            "outbound",
            "bin",
            "shelf",
            "allocation",
            "stocktake",
            "onhand",
            "backorder",
        ],
    },
    ConceptCluster {
        id: "refund",
        zh: &[
            "退款", "退货", "退单", "撤单", "退换", "换货", "冲正", "退费", "拒付", "逆向",
        ],
        en: &[
            "refund",
            "return",
            "returns",
            "rma",
            "chargeback",
            "reversal",
            "reverse",
            "cancel",
            "cancellation",
            "exchange",
            "credit_memo",
        ],
    },
    ConceptCluster {
        id: "invoice",
        zh: &[
            "发票",
            "账单",
            "开票",
            "税务",
            "税率",
            "票据",
            "对账",
            "对账单",
            "应收",
            "应付",
            "记账",
            "凭证",
        ],
        en: &[
            "invoice",
            "bill",
            "receipt",
            "tax",
            "vat",
            "statement",
            "reconciliation",
            "reconcile",
            "ledger",
            "receivable",
            "payable",
            "accounting",
            "journal",
        ],
    },
    ConceptCluster {
        id: "approval",
        zh: &[
            "审批",
            "流程",
            "审核",
            "签核",
            "复核",
            "审批流",
            "节点",
            "流转",
            "待办",
            "任务流",
        ],
        en: &[
            "approval",
            "approve",
            "workflow",
            "flow",
            "review",
            "audit_flow",
            "signoff",
            "process",
            "bpm",
            "stage",
            "todo",
            "escalation",
        ],
    },
    ConceptCluster {
        id: "order",
        zh: &[
            "订单",
            "下单",
            "交易单",
            "主单",
            "子单",
            "明细",
            "订单项",
            "行项目",
            "购物单",
            "成交单",
        ],
        en: &[
            "order",
            "orders",
            "ord",
            "trade",
            "transaction",
            "tx",
            "txn",
            "detail",
            "details",
            "line",
            "lines",
            "line_item",
            "order_item",
        ],
    },
    ConceptCluster {
        id: "payment",
        zh: &[
            "支付",
            "付款",
            "收款",
            "充值",
            "扣款",
            "支付单",
            "交易流水",
            "渠道支付",
            "钱包",
            "余额",
            "账户",
        ],
        en: &[
            "payment", "pay", "paid", "charge", "checkout", "deposit", "topup", "wallet",
            "balance", "cashier", "gateway", "capture", "escrow",
        ],
    },
    ConceptCluster {
        id: "coupon",
        zh: &[
            "优惠券",
            "代金券",
            "折扣券",
            "满减",
            "红包",
            "卡券",
            "礼券",
            "核销",
            "折扣",
            "立减",
            "补贴",
        ],
        en: &[
            "coupon",
            "voucher",
            "discount",
            "promo_code",
            "red_packet",
            "gift_card",
            "redeem",
            "redemption",
            "subsidy",
            "allowance",
            "rebate_code",
        ],
    },
    ConceptCluster {
        id: "store",
        zh: &[
            "门店",
            "渠道",
            "网点",
            "分店",
            "专柜",
            "商圈",
            "线下店",
            "终端",
            "代理点",
            "区域",
        ],
        en: &[
            "store",
            "branch",
            "outlet",
            "channel",
            "pos",
            "retail",
            "location",
            "site",
            "region",
            "territory",
            "kiosk",
            "booth",
        ],
    },
    ConceptCluster {
        id: "permission",
        zh: &[
            "权限",
            "角色",
            "授权",
            "访问控制",
            "策略",
            "白名单",
            "令牌",
            "鉴权",
            "登录",
        ],
        en: &[
            "permission",
            "perm",
            "role",
            "rbac",
            "acl",
            "auth",
            "authorize",
            "authorization",
            "policy",
            "grant",
            "scope",
            "token",
            "session",
            "login",
            "sso",
            "oauth",
        ],
    },
    ConceptCluster {
        id: "tenant",
        zh: &[
            "租户",
            "组织",
            "企业",
            "公司",
            "团队",
            "工作空间",
            "部门",
            "机构",
            "集团",
            "主体",
        ],
        en: &[
            "tenant",
            "org",
            "organization",
            "company",
            "enterprise",
            "team",
            "workspace",
            "department",
            "dept",
            "unit",
            "entity",
            "division",
        ],
    },
    ConceptCluster {
        id: "audit",
        zh: &[
            "审计",
            "日志",
            "操作记录",
            "变更记录",
            "追踪",
            "流水日志",
            "轨迹",
            "留痕",
            "历史记录",
        ],
        en: &[
            "audit",
            "log",
            "logs",
            "logging",
            "trail",
            "history",
            "changelog",
            "event_log",
            "trace",
            "record",
            "records",
            "revision",
            "snapshot",
        ],
    },
    ConceptCluster {
        id: "customer",
        zh: &[
            "客户",
            "用户",
            "买家",
            "消费者",
            "会员用户",
            "联系人",
            "账号",
            "个人资料",
            "画像",
            "受众",
        ],
        en: &[
            "customer",
            "cust",
            "user",
            "users",
            "buyer",
            "client",
            "consumer",
            "contact",
            "profile",
            "account",
            "audience",
            "person",
            "subscriber",
            "visitor",
        ],
    },
    ConceptCluster {
        id: "employee",
        zh: &[
            "员工",
            "人员",
            "职员",
            "同事",
            "人事",
            "考勤",
            "薪资",
            "绩效",
            "岗位",
            "排班",
            "运营人员",
            "销售员",
        ],
        en: &[
            "employee",
            "emp",
            "staff",
            "worker",
            "hr",
            "payroll",
            "salary",
            "attendance",
            "shift",
            "position",
            "operator",
            "agent",
            "salesperson",
            "rep",
        ],
    },
    ConceptCluster {
        id: "cart",
        zh: &["购物车", "加购", "收藏", "心愿单", "清单", "草稿单"],
        en: &[
            "cart",
            "basket",
            "bag",
            "wishlist",
            "favorite",
            "favourite",
            "bookmark",
            "checkout_draft",
        ],
    },
    ConceptCluster {
        id: "price",
        zh: &[
            "价格",
            "定价",
            "报价",
            "价目表",
            "费率",
            "成本",
            "成本价",
            "售价",
            "毛利率",
            "调价",
            "汇率",
            "币种",
        ],
        en: &[
            "price",
            "pricing",
            "quote",
            "quotation",
            "tariff",
            "rate",
            "cost",
            "msrp",
            "currency",
            "fx",
            "exchange_rate",
            "fee",
            "markup",
        ],
    },
    ConceptCluster {
        id: "category",
        zh: &[
            "类目", "分类", "品类", "标签", "属性", "规格", "型号", "品牌", "目录", "层级",
        ],
        en: &[
            "category",
            "cat",
            "taxonomy",
            "tag",
            "tags",
            "label",
            "attribute",
            "attr",
            "spec",
            "variant",
            "brand",
            "class",
        ],
    },
    ConceptCluster {
        id: "content",
        zh: &[
            "内容",
            "文章",
            "帖子",
            "视频",
            "图文",
            "直播",
            "短视频",
            "评论",
            "评价",
            "晒单",
            "笔记",
            "动态",
            "素材库",
        ],
        en: &[
            "content",
            "article",
            "post",
            "video",
            "live",
            "livestream",
            "broadcast",
            "comment",
            "rating",
            "note",
            "feed",
            "asset",
            "clip",
            "story",
        ],
    },
    ConceptCluster {
        id: "notification",
        zh: &[
            "通知",
            "消息",
            "推送",
            "短信",
            "邮件",
            "站内信",
            "提醒",
            "告警",
            "广播",
            "触达",
            "模板消息",
        ],
        en: &[
            "notification",
            "notify",
            "message",
            "msg",
            "push",
            "sms",
            "email",
            "mail",
            "inbox",
            "reminder",
            "alert",
            "notice",
            "template",
            "webhook",
        ],
    },
    ConceptCluster {
        id: "contract",
        zh: &[
            "合同",
            "协议",
            "签约",
            "条款",
            "框架协议",
            "合作协议",
            "电子签",
            "授权书",
            "标书",
        ],
        en: &[
            "contract",
            "agreement",
            "sign",
            "signature",
            "clause",
            "terms",
            "sla",
            "msa",
            "nda",
            "deal",
            "binding",
        ],
    },
    ConceptCluster {
        id: "project",
        zh: &[
            "项目",
            "任务",
            "里程碑",
            "需求",
            "迭代",
            "排期",
            "看板",
            "冲刺",
            "工时",
            "交付物",
        ],
        en: &[
            "project",
            "proj",
            "task",
            "milestone",
            "sprint",
            "epic",
            "issue",
            "kanban",
            "board",
            "roadmap",
            "deliverable",
            "timesheet",
            "backlog",
        ],
    },
    ConceptCluster {
        id: "report",
        zh: &[
            "报表",
            "统计",
            "指标",
            "汇总",
            "日报",
            "周报",
            "月报",
            "大盘",
            "分析",
            "宽表",
            "主题表",
        ],
        en: &[
            "report",
            "reporting",
            "metric",
            "metrics",
            "kpi",
            "stat",
            "stats",
            "statistics",
            "summary",
            "agg",
            "aggregate",
            "daily",
            "weekly",
            "monthly",
            "dashboard",
            "analytics",
            "dwd",
            "dws",
            "ads",
            "fact",
            "mart",
        ],
    },
    ConceptCluster {
        id: "address",
        zh: &[
            "地址",
            "收货地址",
            "省市区",
            "地区",
            "城市",
            "国家",
            "邮编",
            "坐标",
            "定位",
            "地理",
        ],
        en: &[
            "address",
            "addr",
            "province",
            "city",
            "district",
            "country",
            "zip",
            "postal",
            "geo",
            "lat",
            "lng",
            "coordinate",
            "shipping_address",
        ],
    },
    ConceptCluster {
        id: "device",
        zh: &[
            "设备",
            "终端设备",
            "硬件",
            "机器",
            "传感器",
            "物联网",
            "资产设备",
            "机型",
            "版本号",
            "客户端",
        ],
        en: &[
            "device",
            "hardware",
            "machine",
            "sensor",
            "iot",
            "equipment",
            "terminal",
            "app_version",
            "os",
            "imei",
            "fingerprint",
        ],
    },
    ConceptCluster {
        id: "schedule",
        zh: &[
            "定时",
            "调度",
            "作业",
            "批处理",
            "队列",
            "同步任务",
            "离线任务",
            "触发器",
            "计划任务",
            "死信",
        ],
        en: &[
            "job",
            "jobs",
            "cron",
            "scheduler",
            "schedule",
            "batch",
            "queue",
            "pipeline",
            "etl",
            "sync",
            "trigger",
            "retry",
            "dlq",
            "backfill",
        ],
    },
    ConceptCluster {
        id: "file",
        zh: &[
            "文件",
            "附件",
            "文档",
            "图片",
            "上传",
            "下载",
            "导出",
            "导入",
            "对象存储",
            "压缩包",
        ],
        en: &[
            "file",
            "files",
            "attachment",
            "document",
            "doc",
            "image",
            "img",
            "photo",
            "upload",
            "download",
            "export",
            "import",
            "blob",
            "storage",
            "s3",
            "oss",
            "archive",
        ],
    },
    ConceptCluster {
        id: "config",
        zh: &[
            "配置",
            "参数",
            "字典",
            "开关",
            "灰度",
            "实验",
            "ab测试",
            "规则",
            "阈值",
            "环境变量",
            "元数据",
        ],
        en: &[
            "config",
            "configuration",
            "setting",
            "settings",
            "param",
            "parameter",
            "dict",
            "dictionary",
            "flag",
            "feature_flag",
            "experiment",
            "ab_test",
            "rule",
            "threshold",
            "metadata",
            "option",
        ],
    },
    ConceptCluster {
        id: "credit",
        zh: &[
            "信用",
            "额度",
            "授信",
            "贷款",
            "分期",
            "利息",
            "账期",
            "逾期",
            "催收",
            "还款",
            "保证金",
            "押金",
        ],
        en: &[
            "credit",
            "quota",
            "limit",
            "loan",
            "installment",
            "interest",
            "overdue",
            "delinquency",
            "collection",
            "repayment",
            "repay",
            "collateral",
            "bond",
        ],
    },
    ConceptCluster {
        id: "bank",
        zh: &[
            "银行",
            "银行卡",
            "卡号",
            "开户行",
            "联行号",
            "绑定卡",
            "对公账户",
            "收款账户",
            "资金账户",
        ],
        en: &[
            "bank",
            "card",
            "bank_account",
            "iban",
            "swift",
            "routing",
            "beneficiary",
            "payee",
            "fund",
            "treasury",
            "capital",
        ],
    },
    ConceptCluster {
        id: "booking",
        zh: &[
            "预约", "预订", "预定", "排号", "挂号", "房态", "座位", "行程", "票务", "核票", "入住",
            "退房",
        ],
        en: &[
            "booking",
            "book",
            "reservation",
            "reserve",
            "appointment",
            "slot",
            "seat",
            "itinerary",
            "checkin",
            "stay",
            "room",
            "venue",
            "pass",
        ],
    },
    ConceptCluster {
        id: "learning",
        zh: &[
            "课程",
            "培训",
            "考试",
            "题库",
            "学员",
            "讲师",
            "证书",
            "成绩",
            "学习进度",
        ],
        en: &[
            "course",
            "lesson",
            "training",
            "exam",
            "quiz",
            "question",
            "student",
            "learner",
            "instructor",
            "teacher",
            "certificate",
            "grade",
            "curriculum",
        ],
    },
    ConceptCluster {
        id: "medical",
        zh: &[
            "患者",
            "病人",
            "医生",
            "诊疗",
            "处方",
            "病历",
            "挂号单",
            "体检",
            "药品",
            "医保",
            "医院",
        ],
        en: &[
            "patient",
            "doctor",
            "physician",
            "clinic",
            "hospital",
            "diagnosis",
            "prescription",
            "medical",
            "health",
            "pharmacy",
            "drug",
            "insurance",
        ],
    },
    ConceptCluster {
        id: "social",
        zh: &[
            "关注", "粉丝", "好友", "群组", "私信", "点赞", "转发", "分享", "拉黑", "互动", "社区",
            "话题",
        ],
        en: &[
            "follow",
            "follower",
            "fan",
            "friend",
            "community",
            "group",
            "chat",
            "dm",
            "like",
            "share",
            "repost",
            "mention",
            "topic",
            "hashtag",
            "social",
            "relation",
        ],
    },
    ConceptCluster {
        id: "points",
        zh: &[
            "积分",
            "成长值",
            "经验值",
            "勋章",
            "签到",
            "抽奖",
            "兑换",
            "奖品",
            "任务奖励",
            "金币",
        ],
        en: &[
            "point",
            "points",
            "coin",
            "coins",
            "credit_point",
            "badge",
            "medal",
            "lottery",
            "draw",
            "prize",
            "xp",
            "gamification",
        ],
    },
    ConceptCluster {
        id: "quality",
        zh: &[
            "质检",
            "巡检",
            "抽检",
            "缺陷",
            "不良品",
            "良品率",
            "验收",
            "检验",
            "标准",
            "合规检查",
        ],
        en: &[
            "quality",
            "qa",
            "qc",
            "inspection",
            "inspect",
            "defect",
            "acceptance",
            "check",
            "checklist",
            "standard",
            "audit_item",
            "sample",
        ],
    },
];

struct OwnedConceptCluster {
    id: String,
    zh: Vec<String>,
    en: Vec<String>,
}

struct ConceptLexicon {
    model_id: String,
    clusters: Vec<OwnedConceptCluster>,
    en_map: HashMap<String, Vec<String>>,
    is_downloaded_pack: bool,
}

impl ConceptLexicon {
    fn from_clusters(
        model_id: String,
        clusters: Vec<OwnedConceptCluster>,
        is_downloaded_pack: bool,
    ) -> Self {
        let mut en_map: HashMap<String, Vec<String>> = HashMap::new();
        for cluster in &clusters {
            for word in &cluster.en {
                let entry = en_map.entry(word.clone()).or_default();
                if !entry.iter().any(|existing| existing == &cluster.id) {
                    entry.push(cluster.id.clone());
                }
            }
        }
        Self {
            model_id,
            clusters,
            en_map,
            is_downloaded_pack,
        }
    }

    fn builtin_clusters() -> Vec<OwnedConceptCluster> {
        CONCEPT_CLUSTERS
            .iter()
            .map(|cluster| OwnedConceptCluster {
                id: cluster.id.to_owned(),
                zh: cluster.zh.iter().map(|&s| s.to_owned()).collect(),
                en: cluster.en.iter().map(|&s| s.to_owned()).collect(),
            })
            .collect()
    }

    fn builtin() -> Arc<Self> {
        static BUILTIN: OnceLock<Arc<ConceptLexicon>> = OnceLock::new();
        Arc::clone(BUILTIN.get_or_init(|| {
            Arc::new(Self::from_clusters(
                BUILTIN_MODEL_ID.to_owned(),
                Self::builtin_clusters(),
                false,
            ))
        }))
    }

    fn with_pack(bundle: &SemanticPackBundle) -> Arc<Self> {
        let mut clusters = Self::builtin_clusters();
        let mut by_id: HashMap<String, usize> = clusters
            .iter()
            .enumerate()
            .map(|(idx, cluster)| (cluster.id.clone(), idx))
            .collect();

        for pack_cluster in &bundle.clusters {
            let id = pack_cluster.id.trim().to_ascii_lowercase();
            if id.is_empty() {
                continue;
            }
            let normalized_zh: Vec<String> = pack_cluster
                .zh
                .iter()
                .map(|phrase| phrase.trim().nfkc().collect::<String>().to_lowercase())
                .filter(|phrase| !phrase.is_empty())
                .collect();
            let normalized_en: Vec<String> = pack_cluster
                .en
                .iter()
                .map(|word| word.trim().to_ascii_lowercase())
                .filter(|word| !word.is_empty())
                .collect();

            if let Some(&existing_idx) = by_id.get(&id) {
                let target = &mut clusters[existing_idx];
                for phrase in normalized_zh {
                    if !target.zh.contains(&phrase) {
                        target.zh.push(phrase);
                    }
                }
                for word in normalized_en {
                    if !target.en.contains(&word) {
                        target.en.push(word);
                    }
                }
            } else {
                let mut zh = Vec::new();
                for phrase in normalized_zh {
                    if !zh.contains(&phrase) {
                        zh.push(phrase);
                    }
                }
                let mut en = Vec::new();
                for word in normalized_en {
                    if !en.contains(&word) {
                        en.push(word);
                    }
                }
                if zh.is_empty() && en.is_empty() {
                    continue;
                }
                let idx = clusters.len();
                clusters.push(OwnedConceptCluster {
                    id: id.clone(),
                    zh,
                    en,
                });
                by_id.insert(id, idx);
            }
        }

        Arc::new(Self::from_clusters(
            bundle.model_id.trim().to_owned(),
            clusters,
            true,
        ))
    }
}

fn is_cjk(ch: char) -> bool {
    matches!(
        ch,
        '\u{3400}'..='\u{4DBF}'
            | '\u{4E00}'..='\u{9FFF}'
            | '\u{F900}'..='\u{FAFF}'
            | '\u{20000}'..='\u{2A6DF}'
    )
}

fn is_english_stopword(token: &str) -> bool {
    matches!(
        token,
        "the"
            | "and"
            | "for"
            | "with"
            | "from"
            | "that"
            | "this"
            | "are"
            | "was"
            | "were"
            | "has"
            | "have"
            | "had"
            | "not"
            | "but"
            | "its"
            | "can"
            | "will"
            | "null"
            | "true"
            | "false"
    )
}

/// Deterministic lightweight English stemmer for database identifiers and prose.
fn stem_english(word: &str) -> String {
    let bytes = word.as_bytes();
    let len = bytes.len();
    if len <= 3 {
        return word.to_owned();
    }
    if len > 4 && word.ends_with("ies") {
        return format!("{}y", &word[..len - 3]);
    }
    if len > 4 && word.ends_with("ves") {
        return format!("{}f", &word[..len - 3]);
    }
    if len > 4
        && (word.ends_with("sses")
            || word.ends_with("shes")
            || word.ends_with("ches")
            || word.ends_with("xes")
            || word.ends_with("zes"))
    {
        return word[..len - 2].to_owned();
    }
    if len > 5 && word.ends_with("ing") {
        let base = &word[..len - 3];
        if base.len() >= 3 {
            let b = base.as_bytes();
            if b[b.len() - 1] == b[b.len() - 2] && b[b.len() - 1] != b's' && b[b.len() - 1] != b'l'
            {
                return base[..base.len() - 1].to_owned();
            }
            return base.to_owned();
        }
    }
    if len > 4 && word.ends_with("ed") {
        let base = &word[..len - 2];
        if base.len() >= 3 {
            let b = base.as_bytes();
            if b[b.len() - 1] == b[b.len() - 2] && b[b.len() - 1] != b's' && b[b.len() - 1] != b'l'
            {
                return base[..base.len() - 1].to_owned();
            }
            return base.to_owned();
        }
    }
    if len > 3
        && word.ends_with('s')
        && !word.ends_with("ss")
        && !word.ends_with("us")
        && !word.ends_with("is")
    {
        return word[..len - 1].to_owned();
    }
    word.to_owned()
}

/// Splits `snake_case`, `kebab-case`, `camelCase`, `PascalCase`, and mixed CJK/ASCII identifiers.
fn split_identifier(raw: &str) -> String {
    let normalized: String = raw.nfkc().collect();
    let chars: Vec<char> = normalized.chars().collect();
    let mut out = String::with_capacity(normalized.len() + 8);

    for (index, &ch) in chars.iter().enumerate() {
        let prev = index.checked_sub(1).and_then(|i| chars.get(i).copied());
        let next = chars.get(index + 1).copied();

        if ch.is_ascii_alphanumeric() {
            let boundary = prev.is_some_and(|p| {
                if !p.is_ascii_alphanumeric() {
                    return true;
                }
                if p.is_ascii_lowercase() && ch.is_ascii_uppercase() {
                    return true;
                }
                if p.is_ascii_uppercase()
                    && ch.is_ascii_uppercase()
                    && next.is_some_and(|n| n.is_ascii_lowercase())
                {
                    return true;
                }
                if p.is_ascii_digit() != ch.is_ascii_digit() {
                    return true;
                }
                false
            });
            if boundary && !out.is_empty() && !out.ends_with(' ') {
                out.push(' ');
            }
            out.push(ch.to_ascii_lowercase());
        } else if is_cjk(ch) {
            if prev.is_some_and(|p| !is_cjk(p)) && !out.is_empty() && !out.ends_with(' ') {
                out.push(' ');
            }
            out.push(ch);
        } else if !out.is_empty() && !out.ends_with(' ') {
            out.push(' ');
        }
    }

    out.trim().to_owned()
}

struct ExtractedFeatures {
    concepts: HashMap<String, u16>,
    lexical_terms: HashMap<String, u16>,
    subwords: HashMap<String, u16>,
}

impl ExtractedFeatures {
    fn bm25_terms(&self) -> HashMap<String, u16> {
        let mut combined: HashMap<String, u16> = self.lexical_terms.clone();
        for (concept, &count) in &self.concepts {
            let key = format!("@c:{concept}");
            let entry = combined.entry(key).or_insert(0);
            *entry = entry.saturating_add(count);
        }
        if combined.len() <= MAX_STORED_TERMS {
            return combined;
        }
        let mut ranked: Vec<(String, u16)> = combined.into_iter().collect();
        ranked.sort_unstable_by(|a, b| {
            let a_concept = a.0.starts_with("@c:");
            let b_concept = b.0.starts_with("@c:");
            b_concept
                .cmp(&a_concept)
                .then_with(|| b.1.cmp(&a.1))
                .then_with(|| a.0.cmp(&b.0))
        });
        ranked.truncate(MAX_STORED_TERMS);
        ranked.into_iter().collect()
    }

    fn sorted_concepts(&self) -> Vec<String> {
        let mut list: Vec<String> = self.concepts.keys().cloned().collect();
        list.sort_unstable();
        list
    }
}

fn bump_count<K: Eq + std::hash::Hash>(map: &mut HashMap<K, u16>, key: K) {
    let entry = map.entry(key).or_insert(0);
    *entry = entry.saturating_add(1);
}

fn extract_features_with_lexicon(text: &str, lexicon: &ConceptLexicon) -> ExtractedFeatures {
    let split = split_identifier(text);
    let en_map = &lexicon.en_map;
    let mut concepts: HashMap<String, u16> = HashMap::new();
    let mut lexical_terms: HashMap<String, u16> = HashMap::new();
    let mut subwords: HashMap<String, u16> = HashMap::new();

    let mut ascii_tokens: Vec<String> = Vec::new();
    let mut has_cjk = false;

    for token in split.split_whitespace() {
        if token.chars().all(|ch| ch.is_ascii_alphanumeric()) {
            if token.len() < 2
                || token.chars().all(|ch| ch.is_ascii_digit())
                || is_english_stopword(token)
            {
                continue;
            }
            let stem = stem_english(token);
            bump_count(&mut lexical_terms, token.to_owned());
            if stem != token && stem.len() >= 2 {
                bump_count(&mut lexical_terms, stem.clone());
            }

            let mut matched_concepts: Vec<&str> = Vec::new();
            if let Some(ids) = en_map.get(token) {
                matched_concepts.extend(ids.iter().map(String::as_str));
            }
            if stem != token
                && let Some(ids) = en_map.get(stem.as_str())
            {
                for id in ids {
                    if !matched_concepts.contains(&id.as_str()) {
                        matched_concepts.push(id.as_str());
                    }
                }
            }
            for id in matched_concepts {
                bump_count(&mut concepts, id.to_owned());
            }

            // Character 2-3grams for subword resilience (e.g. partial names or typos).
            if token.len() >= 3 {
                let capped = &token[..token.len().min(24)];
                for window in capped.as_bytes().windows(2) {
                    if let Ok(gram) = std::str::from_utf8(window) {
                        bump_count(&mut subwords, gram.to_owned());
                    }
                }
                for window in capped.as_bytes().windows(3) {
                    if let Ok(gram) = std::str::from_utf8(window) {
                        bump_count(&mut subwords, gram.to_owned());
                    }
                }
            }

            ascii_tokens.push(token.to_owned());
        } else if token.chars().all(is_cjk) {
            has_cjk = true;
            let chars: Vec<char> = token.chars().collect();
            if chars.len() == 1 {
                bump_count(&mut lexical_terms, token.to_owned());
            } else {
                for window in chars.windows(2) {
                    let gram: String = window.iter().collect();
                    bump_count(&mut lexical_terms, gram.clone());
                    bump_count(&mut subwords, gram);
                }
                for window in chars.windows(3) {
                    let gram: String = window.iter().collect();
                    bump_count(&mut subwords, gram);
                }
            }
        }
    }

    // Check adjacent ASCII bigrams like `after_sale`, `line_item`, `bank_account`.
    for pair in ascii_tokens.windows(2) {
        let joined = format!("{}_{}", pair[0], pair[1]);
        if let Some(ids) = en_map.get(joined.as_str()) {
            for id in ids {
                bump_count(&mut concepts, id.clone());
            }
            bump_count(&mut lexical_terms, joined);
        }
    }

    // Bilingual Chinese concept matching against normalized text when CJK is present.
    if has_cjk {
        let normalized_lower: String = text.nfkc().collect::<String>().to_lowercase();
        for cluster in &lexicon.clusters {
            let mut cluster_hits: u16 = 0;
            for phrase in &cluster.zh {
                if normalized_lower.contains(phrase.as_str()) {
                    cluster_hits = cluster_hits.saturating_add(1);
                    bump_count(&mut lexical_terms, phrase.clone());
                }
            }
            if cluster_hits > 0 {
                let entry = concepts.entry(cluster.id.clone()).or_insert(0);
                *entry = entry.saturating_add(cluster_hits);
            }
        }
    }

    ExtractedFeatures {
        concepts,
        lexical_terms,
        subwords,
    }
}

/// Deterministic FNV-1a + `SplitMix64` finalizer for signed feature hashing.
fn stable_hash64(tag: u8, seed: u64, bytes: &[u8]) -> u64 {
    let mut hash: u64 =
        0xcbf2_9ce4_8422_2325 ^ u64::from(tag) ^ seed.wrapping_mul(0x9e37_79b9_7f4a_7c15);
    for &byte in bytes {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash ^= hash >> 30;
    hash = hash.wrapping_mul(0xbf58_476d_1ce4_e5b9);
    hash ^= hash >> 27;
    hash = hash.wrapping_mul(0x94d0_49bb_1331_11eb);
    hash ^ (hash >> 31)
}

fn project_signed(vec: &mut [f32], tag: u8, bytes: &[u8], weight: f32, projections: u64) {
    let dims = vec.len();
    if dims == 0 {
        return;
    }
    for i in 0..projections {
        let h = stable_hash64(tag, i, bytes);
        #[allow(clippy::cast_possible_truncation)]
        let idx = (h as usize) % dims;
        let sign = if ((h >> 63) & 1) == 0 {
            1.0_f32
        } else {
            -1.0_f32
        };
        vec[idx] += sign * weight;
    }
}

fn l2_normalize(vec: &mut [f32]) {
    let norm_sq: f32 = vec.iter().map(|v| v * v).sum();
    if norm_sq > f32::EPSILON {
        let inv = norm_sq.sqrt().recip();
        for value in vec {
            *value *= inv;
        }
    }
}

fn dot_product(a: &[f32], b: &[f32]) -> f32 {
    if a.len() != b.len() {
        return 0.0;
    }
    a.iter().zip(b.iter()).map(|(x, y)| x * y).sum()
}

fn encode_vector(vec: &[f32]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(vec.len() * 4);
    for &value in vec {
        bytes.extend_from_slice(&value.to_le_bytes());
    }
    bytes
}

fn decode_vector(blob: &[u8], expected_dims: usize) -> Option<Vec<f32>> {
    if blob.len() != expected_dims.checked_mul(4)? {
        return None;
    }
    Some(
        blob.chunks_exact(4)
            .map(|chunk| f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
            .collect(),
    )
}

/// Optional external model pack manifest inside `app_cache_dir/semantic-packs/`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExternalPackManifest {
    model_id: String,
    model_file: String,
}

fn is_safe_relative_name(value: &str) -> bool {
    let trimmed = value.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 128
        && !trimmed.starts_with('/')
        && !trimmed.contains("..")
        && !trimmed.chars().any(char::is_control)
}

fn inspect_pack_dir(dir: &Path) -> Option<String> {
    let manifest_path = dir.join("manifest.json");
    let raw = std::fs::read_to_string(&manifest_path).ok()?;
    let manifest: ExternalPackManifest = serde_json::from_str(&raw).ok()?;
    let model_id = manifest.model_id.trim();
    if model_id.is_empty()
        || model_id.len() > 128
        || model_id.chars().any(char::is_control)
        || !is_safe_relative_name(&manifest.model_file)
    {
        return None;
    }
    let artifact = dir.join(manifest.model_file.trim());
    artifact.exists().then(|| model_id.to_owned())
}

fn detect_external_pack_model_id(packs_dir: &Path) -> Option<String> {
    if !packs_dir.is_dir() {
        return None;
    }
    if let Some(model_id) = inspect_pack_dir(packs_dir) {
        return Some(model_id);
    }
    let mut entries: Vec<PathBuf> = std::fs::read_dir(packs_dir)
        .ok()?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.is_dir())
        .collect();
    entries.sort();
    for entry in entries {
        if let Some(model_id) = inspect_pack_dir(&entry) {
            return Some(model_id);
        }
    }
    None
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SemanticIndexStatus {
    pub(crate) enabled: bool,
    pub(crate) installed: bool,
    pub(crate) model_id: String,
    pub(crate) indexed_tables: u64,
    pub(crate) storage_bytes: u64,
    pub(crate) pack_state: SemanticPackState,
    pub(crate) pack_source: SemanticPackSource,
    pub(crate) download_progress: Option<u8>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SemanticSyncInput {
    pub(crate) source_id: Uuid,
    pub(crate) snapshot_id: Uuid,
}

#[derive(Debug, Default, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[allow(clippy::struct_field_names)]
pub(crate) struct SemanticSyncResult {
    pub(crate) indexed_tables: u64,
    pub(crate) skipped_tables: u64,
    pub(crate) removed_tables: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SemanticSearchInput {
    pub(crate) source_id: Uuid,
    pub(crate) snapshot_id: Uuid,
    pub(crate) query: String,
    #[serde(default)]
    pub(crate) limit: Option<usize>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SemanticRecallHit {
    pub(crate) table_key: String,
    pub(crate) score: f64,
}

struct EncodedTableRow {
    table_key: String,
    fingerprint: String,
    dims: i64,
    vector_blob: Vec<u8>,
    terms_json: String,
    concepts_json: String,
}

struct CachedTableEntry {
    table_key: String,
    vector: Vec<f32>,
    term_freqs: HashMap<String, u16>,
    doc_len: u32,
    concepts: Vec<String>,
}

struct CachedScope {
    model_id: String,
    generation: u64,
    entries: Vec<CachedTableEntry>,
    doc_freq: HashMap<String, u32>,
    avg_doc_len: f64,
}

impl CachedScope {
    fn from_entries(model_id: String, generation: u64, entries: Vec<CachedTableEntry>) -> Self {
        let mut doc_freq: HashMap<String, u32> = HashMap::new();
        let mut total_len: u64 = 0;
        for entry in &entries {
            total_len = total_len.saturating_add(u64::from(entry.doc_len));
            for term in entry.term_freqs.keys() {
                let df = doc_freq.entry(term.clone()).or_insert(0);
                *df = df.saturating_add(1);
            }
        }
        #[allow(clippy::cast_precision_loss)]
        let avg_doc_len = if entries.is_empty() {
            1.0
        } else {
            (total_len as f64 / entries.len() as f64).max(1.0)
        };
        Self {
            model_id,
            generation,
            entries,
            doc_freq,
            avg_doc_len,
        }
    }
}

#[derive(Default)]
struct ScopeCache {
    entries: HashMap<String, Arc<CachedScope>>,
    versions: HashMap<String, u64>,
}

impl ScopeCache {
    fn clear(&mut self) {
        self.entries.clear();
        for version in self.versions.values_mut() {
            *version = version.wrapping_add(1);
        }
    }

    fn remove(&mut self, scope: &str) {
        self.entries.remove(scope);
        let version = self.versions.entry(scope.to_owned()).or_default();
        *version = version.wrapping_add(1);
    }

    fn update(&mut self, scope: String, cached: Option<Arc<CachedScope>>) {
        let version = self.versions.entry(scope.clone()).or_default();
        *version = version.wrapping_add(1);
        if let Some(cached) = cached {
            self.entries.insert(scope, cached);
        } else {
            self.entries.remove(&scope);
        }
    }

    fn version(&self, scope: &str) -> u64 {
        self.versions.get(scope).copied().unwrap_or(0)
    }
}

pub(crate) struct LocalSemanticIndex {
    path: PathBuf,
    packs_dir: PathBuf,
    pool: Mutex<Option<SqlitePool>>,
    mutation: Mutex<()>,
    scopes: RwLock<ScopeCache>,
    custom_embedder: Option<Arc<dyn SemanticEmbedder>>,
    neural_embedder: std::sync::RwLock<Option<Arc<LazyNeuralEmbedder>>>,
    lexicon: std::sync::RwLock<Arc<ConceptLexicon>>,
    download_flight: Arc<Mutex<()>>,
    download_state: std::sync::Mutex<PackDownloadState>,
    pack_epoch: AtomicU64,
    pack_epoch_tx: tokio::sync::watch::Sender<u64>,
    // Bit 0 stores enabled; upper 63 bits store generation.
    state: Arc<AtomicU64>,
}

impl LocalSemanticIndex {
    pub(crate) fn new(cache_dir: &Path, enabled: bool) -> Self {
        let packs_dir = cache_dir.join(PACKS_DIR_NAME);
        let (lexicon, neural_embedder) = match load_installed_pack(&packs_dir) {
            Some(InstalledPack::NeuralBert {
                model_id,
                dimensions,
                dir,
            }) => (
                ConceptLexicon::builtin(),
                Some(Arc::new(LazyNeuralEmbedder::new(model_id, dimensions, dir))),
            ),
            Some(InstalledPack::ConceptClusters(bundle)) => {
                (ConceptLexicon::with_pack(&bundle), None)
            }
            None => (ConceptLexicon::builtin(), None),
        };
        let (pack_epoch_tx, _) = tokio::sync::watch::channel(0_u64);
        Self {
            path: cache_dir.join(DB_FILENAME),
            packs_dir,
            pool: Mutex::new(None),
            mutation: Mutex::new(()),
            scopes: RwLock::new(ScopeCache::default()),
            custom_embedder: None,
            neural_embedder: std::sync::RwLock::new(neural_embedder),
            lexicon: std::sync::RwLock::new(lexicon),
            download_flight: Arc::new(Mutex::new(())),
            download_state: std::sync::Mutex::new(PackDownloadState::Idle),
            pack_epoch: AtomicU64::new(0),
            pack_epoch_tx,
            state: Arc::new(AtomicU64::new(pack_state(enabled, 0))),
        }
    }

    #[allow(dead_code)]
    pub(crate) fn with_embedder(
        cache_dir: &Path,
        enabled: bool,
        embedder: Arc<dyn SemanticEmbedder>,
    ) -> Self {
        let (pack_epoch_tx, _) = tokio::sync::watch::channel(0_u64);
        Self {
            path: cache_dir.join(DB_FILENAME),
            packs_dir: cache_dir.join(PACKS_DIR_NAME),
            pool: Mutex::new(None),
            mutation: Mutex::new(()),
            scopes: RwLock::new(ScopeCache::default()),
            custom_embedder: Some(embedder),
            neural_embedder: std::sync::RwLock::new(None),
            lexicon: std::sync::RwLock::new(ConceptLexicon::builtin()),
            download_flight: Arc::new(Mutex::new(())),
            download_state: std::sync::Mutex::new(PackDownloadState::Idle),
            pack_epoch: AtomicU64::new(0),
            pack_epoch_tx,
            state: Arc::new(AtomicU64::new(pack_state(enabled, 0))),
        }
    }

    fn active_lexicon(&self) -> Arc<ConceptLexicon> {
        Arc::clone(
            &self
                .lexicon
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner),
        )
    }

    fn active_neural(&self) -> Option<Arc<LazyNeuralEmbedder>> {
        self.neural_embedder
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    fn swap_neural_embedder(&self, next: Option<Arc<LazyNeuralEmbedder>>) {
        let previous = {
            let mut slot = self
                .neural_embedder
                .write()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            std::mem::replace(&mut *slot, next)
        };
        if let Some(old) = previous {
            old.unload();
        }
    }

    fn unload_active_neural(&self) {
        if let Some(neural) = self.active_neural() {
            neural.unload();
        }
    }

    /// Unloads the lazy neural model if it has been idle for at least `max_idle`,
    /// returning resident neural tensor memory to 0 MB.
    pub(crate) fn unload_neural_if_idle(&self, max_idle: Duration) -> bool {
        self.active_neural()
            .is_some_and(|neural| neural.unload_if_idle(max_idle))
    }

    #[cfg(test)]
    pub(crate) fn is_neural_active(&self) -> bool {
        self.custom_embedder.is_none() && self.active_neural().is_some()
    }

    #[cfg(test)]
    pub(crate) fn is_neural_model_loaded(&self) -> bool {
        self.active_neural()
            .is_some_and(|neural| neural.is_loaded())
    }

    fn embedder_dimensions_for(&self, neural: Option<&LazyNeuralEmbedder>) -> usize {
        if let Some(embedder) = &self.custom_embedder {
            embedder.dimensions()
        } else if let Some(neural) = neural {
            neural.dimensions()
        } else {
            BUILTIN_DIMENSIONS
        }
    }

    fn embed_text_non_neural(&self, text: &str, lexicon: &ConceptLexicon) -> Vec<f32> {
        if let Some(embedder) = &self.custom_embedder {
            embedder.embed(text)
        } else {
            embed_with_lexicon(text, lexicon)
        }
    }

    fn effective_model_id(
        &self,
        lexicon: &ConceptLexicon,
        neural: Option<&LazyNeuralEmbedder>,
    ) -> String {
        if self.custom_embedder.is_none()
            && let Some(neural) = neural
        {
            return neural.model_id().to_owned();
        }
        if lexicon.is_downloaded_pack {
            return lexicon.model_id.clone();
        }
        detect_external_pack_model_id(&self.packs_dir).unwrap_or_else(|| {
            self.custom_embedder
                .as_ref()
                .map_or_else(|| lexicon.model_id.clone(), |e| e.model_id().to_owned())
        })
    }

    pub(crate) fn packs_dir(&self) -> &Path {
        &self.packs_dir
    }

    pub(crate) fn has_downloaded_pack(&self) -> bool {
        self.active_neural().is_some() || self.active_lexicon().is_downloaded_pack
    }

    pub(crate) fn is_uninstalled_marked(&self) -> bool {
        is_uninstalled_marked(&self.packs_dir)
    }

    pub(crate) fn pack_epoch(&self) -> u64 {
        self.pack_epoch.load(Ordering::Acquire)
    }

    pub(crate) fn subscribe_pack_epoch(&self) -> tokio::sync::watch::Receiver<u64> {
        self.pack_epoch_tx.subscribe()
    }

    fn bump_pack_epoch(&self) {
        let next = self
            .pack_epoch
            .fetch_add(1, Ordering::AcqRel)
            .wrapping_add(1);
        self.pack_epoch_tx.send_replace(next);
    }

    pub(crate) fn try_acquire_download_flight(&self) -> Option<tokio::sync::OwnedMutexGuard<()>> {
        Arc::clone(&self.download_flight).try_lock_owned().ok()
    }

    pub(crate) fn set_download_state(&self, next: PackDownloadState) {
        *self
            .download_state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = next;
    }

    #[cfg(test)]
    pub(crate) fn download_state(&self) -> PackDownloadState {
        *self
            .download_state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Hot-reloads the installed semantic pack from `semantic-packs/active/`
    /// (either a v2 `neuralBert` model or a v1 `pack.json` concept bundle).
    /// Immediately unloads any previous neural model, clears in-memory scope caches,
    /// and increments generation so subsequent sync/search operations use the new engine.
    pub(crate) async fn reload_pack(&self) -> bool {
        let _guard = self.lock().await;
        let Some(installed) = load_installed_pack(&self.packs_dir) else {
            return false;
        };
        let (next_lexicon, next_neural) = match installed {
            InstalledPack::NeuralBert {
                model_id,
                dimensions,
                dir,
            } => (
                ConceptLexicon::builtin(),
                Some(Arc::new(LazyNeuralEmbedder::new(model_id, dimensions, dir))),
            ),
            InstalledPack::ConceptClusters(bundle) => (ConceptLexicon::with_pack(&bundle), None),
        };
        *self
            .lexicon
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = next_lexicon;
        self.swap_neural_embedder(next_neural);
        self.scopes.write().await.clear();
        self.bump_generation();
        true
    }

    pub(crate) async fn clear_uninstalled_marker(&self) {
        let _guard = self.lock().await;
        remove_uninstalled_marker(&self.packs_dir);
    }

    /// Physically removes downloaded semantic packs and vector cache, immediately unloads
    /// any loaded neural model, writes the local uninstall marker so startup does not
    /// re-download against user intent, and reverts the runtime embedder to builtin fallback.
    pub(crate) async fn uninstall_pack(&self) -> Result<SemanticIndexStatus, sqlx::Error> {
        {
            let _guard = self.lock().await;
            self.bump_pack_epoch();
            self.bump_generation();
            self.scopes.write().await.clear();
            self.swap_neural_embedder(None);
            *self
                .lexicon
                .write()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = ConceptLexicon::builtin();
            self.set_download_state(PackDownloadState::Idle);
            remove_active_pack_files(&self.packs_dir).map_err(sqlx::Error::Io)?;
            write_uninstalled_marker(&self.packs_dir).map_err(sqlx::Error::Io)?;
            if self.has_pool().await || self.path.exists() {
                let _ = self.delete_all_rows().await;
                self.close_and_remove_files().await?;
            }
        }
        Ok(self.status().await)
    }

    /// Removes both the `SQLite` vector cache and all downloaded semantic pack storage
    /// (including any uninstall marker) for factory reset.
    pub(crate) async fn factory_reset(&self) -> Result<u64, sqlx::Error> {
        let _guard = self.lock().await;
        self.bump_pack_epoch();
        self.bump_generation();
        self.scopes.write().await.clear();
        self.swap_neural_embedder(None);
        *self
            .lexicon
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = ConceptLexicon::builtin();
        self.set_download_state(PackDownloadState::Idle);
        let _ = remove_all_pack_storage(&self.packs_dir);
        if !self.has_pool().await && !self.path.exists() {
            return Ok(0);
        }
        let deleted = self.delete_all_rows().await.unwrap_or(0);
        self.close_and_remove_files().await?;
        Ok(deleted)
    }

    async fn has_pool(&self) -> bool {
        self.pool.lock().await.is_some()
    }

    async fn pool(&self) -> Result<SqlitePool, sqlx::Error> {
        let mut guard = self.pool.lock().await;
        if let Some(pool) = guard.as_ref() {
            return Ok(pool.clone());
        }
        let pool = local_sqlite_cache::open_or_rebuild_pool(&self.path, CACHE_SCHEMA).await?;
        *guard = Some(pool.clone());
        Ok(pool)
    }

    async fn try_open_existing(&self) -> Result<Option<SqlitePool>, sqlx::Error> {
        let mut guard = self.pool.lock().await;
        if let Some(pool) = guard.as_ref() {
            return Ok(Some(pool.clone()));
        }
        let Some(pool) = local_sqlite_cache::open_existing_pool(&self.path, CACHE_SCHEMA).await?
        else {
            return Ok(None);
        };
        *guard = Some(pool.clone());
        Ok(Some(pool))
    }

    async fn try_open_without_rebuild(&self) -> Result<SqlitePool, sqlx::Error> {
        let mut guard = self.pool.lock().await;
        if let Some(pool) = guard.as_ref() {
            return Ok(pool.clone());
        }
        let pool = local_sqlite_cache::open_pool(&self.path, CACHE_SCHEMA).await?;
        *guard = Some(pool.clone());
        Ok(pool)
    }

    async fn close_and_remove_files(&self) -> Result<(), sqlx::Error> {
        let mut guard = self.pool.lock().await;
        if let Some(pool) = guard.take() {
            pool.close().await;
        }
        local_sqlite_cache::remove_files(&self.path)
            .await
            .map_err(sqlx::Error::Io)
    }

    #[cfg(test)]
    pub(crate) async fn close_pool_for_restart(&self) {
        if let Some(pool) = self.pool.lock().await.take() {
            pool.close().await;
        }
    }

    async fn delete_all_rows(&self) -> Result<u64, sqlx::Error> {
        let pool = self.try_open_without_rebuild().await?;
        let deleted = sqlx::query("DELETE FROM semantic_table_vectors")
            .execute(&pool)
            .await?
            .rows_affected();
        Ok(deleted)
    }

    fn bump_generation(&self) {
        self.state.fetch_add(GENERATION_STEP, Ordering::AcqRel);
    }

    pub(crate) async fn lock(&self) -> MutexGuard<'_, ()> {
        self.mutation.lock().await
    }

    pub(crate) fn generation(&self) -> Option<u64> {
        unpack_generation(self.state.load(Ordering::Acquire))
    }

    pub(crate) async fn set_enabled(&self, enabled: bool) {
        let _guard = self.lock().await;
        let changed = self
            .state
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |current| {
                let was_enabled = (current & ENABLED_BIT) != 0;
                (was_enabled != enabled)
                    .then(|| pack_state(enabled, (current >> 1).wrapping_add(1)))
            })
            .is_ok();
        if changed && !enabled {
            self.bump_pack_epoch();
            self.set_download_state(PackDownloadState::Idle);
            self.scopes.write().await.clear();
            self.unload_active_neural();
        }
    }

    pub(crate) async fn clear(&self) -> Result<u64, sqlx::Error> {
        let _guard = self.lock().await;
        self.bump_generation();
        self.scopes.write().await.clear();
        if !self.has_pool().await && !self.path.exists() {
            return Ok(0);
        }
        let deleted = self.delete_all_rows().await.unwrap_or(0);
        self.close_and_remove_files().await?;
        Ok(deleted)
    }

    /// Caller holds `self.lock()` while removing a source from the main store.
    pub(crate) async fn clear_scope_locked(&self, scope: &str) -> Result<u64, sqlx::Error> {
        self.bump_generation();
        self.scopes.write().await.remove(scope);
        if !self.has_pool().await && !self.path.exists() {
            return Ok(0);
        }
        let pool = self.pool().await?;
        let deleted = sqlx::query("DELETE FROM semantic_table_vectors WHERE scope_key = ?")
            .bind(scope)
            .execute(&pool)
            .await?
            .rows_affected();
        Ok(deleted)
    }

    async fn storage_bytes(&self) -> u64 {
        let mut total = 0_u64;
        for path in [
            self.path.clone(),
            sidecar_path(&self.path, "-wal"),
            sidecar_path(&self.path, "-shm"),
        ] {
            if let Ok(meta) = tokio::fs::metadata(&path).await {
                total = total.saturating_add(meta.len());
            }
        }
        total.saturating_add(packs_storage_bytes(&self.packs_dir))
    }

    pub(crate) async fn status(&self) -> SemanticIndexStatus {
        let enabled = self.generation().is_some();
        let lexicon = self.active_lexicon();
        let neural = self.active_neural();
        let model_id = self.effective_model_id(&lexicon, neural.as_deref());
        let has_downloaded = neural.is_some() || lexicon.is_downloaded_pack;
        let download_state = *self
            .download_state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let pack_source = if has_downloaded {
            SemanticPackSource::Downloaded
        } else {
            SemanticPackSource::Builtin
        };
        let (pack_state, download_progress) = match download_state {
            PackDownloadState::Downloading { progress }
                if enabled && !self.is_uninstalled_marked() =>
            {
                (SemanticPackState::Downloading, Some(progress))
            }
            _ if has_downloaded => (SemanticPackState::Ready, None),
            _ if !enabled || self.is_uninstalled_marked() => {
                (SemanticPackState::NotInstalled, None)
            }
            PackDownloadState::Downloading { progress } => {
                (SemanticPackState::Downloading, Some(progress))
            }
            PackDownloadState::Idle | PackDownloadState::Fallback => {
                (SemanticPackState::BuiltinFallback, None)
            }
        };
        let storage_bytes = self.storage_bytes().await;
        let indexed_tables = if let Ok(Some(pool)) = self.try_open_existing().await {
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM semantic_table_vectors")
                .fetch_one(&pool)
                .await
                .ok()
                .and_then(|count| u64::try_from(count).ok())
                .unwrap_or(0)
        } else {
            0
        };
        SemanticIndexStatus {
            enabled,
            installed: true,
            model_id,
            indexed_tables,
            storage_bytes,
            pack_state,
            pack_source,
            download_progress,
        }
    }

    async fn resolve_scope(store: &LocalSnapshotStore, source_id: Uuid) -> Option<String> {
        let profile = store.get_data_source(source_id).await.ok()??;
        database_scope(&profile).await
    }

    async fn load_scope_from_db(
        &self,
        scope_key: &str,
        model_id: &str,
        expected_dims: usize,
        generation: u64,
    ) -> Result<Option<Arc<CachedScope>>, sqlx::Error> {
        let Some(pool) = self.try_open_existing().await? else {
            return Ok(None);
        };
        let rows: Vec<(String, i64, Vec<u8>, String, String)> = sqlx::query_as(
            "SELECT table_key, dimensions, vector_blob, terms_json, concepts_json
             FROM semantic_table_vectors
             WHERE scope_key = ? AND model_id = ?",
        )
        .bind(scope_key)
        .bind(model_id)
        .fetch_all(&pool)
        .await?;

        let mut entries = Vec::with_capacity(rows.len());
        for (table_key, dims, blob, terms_json, concepts_json) in rows {
            let Ok(dims) = usize::try_from(dims) else {
                continue;
            };
            if dims != expected_dims {
                continue;
            }
            let Some(vector) = decode_vector(&blob, dims) else {
                continue;
            };
            let term_freqs: HashMap<String, u16> =
                serde_json::from_str(&terms_json).unwrap_or_default();
            let doc_len: u32 = term_freqs.values().map(|&v| u32::from(v)).sum();
            let concepts: Vec<String> = serde_json::from_str(&concepts_json).unwrap_or_default();
            entries.push(CachedTableEntry {
                table_key,
                vector,
                term_freqs,
                doc_len,
                concepts,
            });
        }
        Ok(Some(Arc::new(CachedScope::from_entries(
            model_id.to_owned(),
            generation,
            entries,
        ))))
    }

    #[allow(clippy::too_many_lines)]
    pub(crate) async fn sync(
        &self,
        store: &LocalSnapshotStore,
        input: SemanticSyncInput,
    ) -> Result<SemanticSyncResult, String> {
        let Some(generation) = self.generation() else {
            return Ok(SemanticSyncResult::default());
        };
        let Some(snapshot) = store
            .latest_snapshot(input.source_id)
            .await
            .map_err(|_| "Unable to read the latest snapshot for semantic indexing.".to_owned())?
            .filter(|snapshot| snapshot.id == input.snapshot_id)
        else {
            return Err("Local semantic indexing requires the latest snapshot.".into());
        };
        let Some(scope_key) = Self::resolve_scope(store, input.source_id).await else {
            return Ok(SemanticSyncResult::default());
        };

        let table_docs = collect_table_documents(store, &snapshot).await?;

        let lexicon = self.active_lexicon();
        let neural = if self.custom_embedder.is_none() {
            self.active_neural()
        } else {
            None
        };
        let model_id = self.effective_model_id(&lexicon, neural.as_deref());
        let expected_dims = self.embedder_dimensions_for(neural.as_deref());

        let before_scope_version = self.scopes.read().await.version(&scope_key);
        let existing: HashMap<String, (String, String)> = if let Ok(Some(pool)) =
            self.try_open_existing().await
        {
            let existing_rows: Vec<(String, String, String)> = sqlx::query_as(
                    "SELECT table_key, model_id, fingerprint FROM semantic_table_vectors WHERE scope_key = ?",
                )
                .bind(&scope_key)
                .fetch_all(&pool)
                .await
                .map_err(|_| "Unable to read existing semantic index entries.".to_owned())?;
            existing_rows
                .into_iter()
                .map(|(table_key, existing_model, fp)| (table_key, (existing_model, fp)))
                .collect()
        } else {
            HashMap::new()
        };

        if table_docs.is_empty() && existing.is_empty() {
            return Ok(SemanticSyncResult::default());
        }

        let mut current_keys = HashSet::with_capacity(table_docs.len());
        let mut skipped_tables = 0_u64;
        let mut pending_docs: Vec<(String, String, String)> = Vec::new();

        for (table_key, doc_text) in table_docs {
            let fingerprint = sha256(format!("{model_id}:{expected_dims}\0{doc_text}"));
            current_keys.insert(table_key.clone());

            if existing
                .get(&table_key)
                .is_some_and(|(m, fp)| m == &model_id && fp == &fingerprint)
            {
                skipped_tables += 1;
                continue;
            }
            pending_docs.push((table_key, doc_text, fingerprint));
        }

        // Compute embeddings outside `self.mutation` so settings updates, deletes, or uninstall
        // do not stall behind CPU BERT inference.
        let Some(encoded_rows) = self
            .encode_pending_docs(pending_docs, expected_dims, &lexicon, neural, generation)
            .await?
        else {
            return Ok(SemanticSyncResult::default());
        };

        let _guard = self.lock().await;
        if self.generation() != Some(generation) {
            return Ok(SemanticSyncResult::default());
        }
        if self.scopes.read().await.version(&scope_key) != before_scope_version {
            return Ok(SemanticSyncResult::default());
        }
        let still_latest = store
            .latest_snapshot(input.source_id)
            .await
            .map_err(|_| "Unable to read the latest snapshot for semantic indexing.".to_owned())?
            .is_some_and(|latest| latest.id == input.snapshot_id);
        if !still_latest {
            return Ok(SemanticSyncResult::default());
        }
        let current_lexicon = self.active_lexicon();
        let current_neural = if self.custom_embedder.is_none() {
            self.active_neural()
        } else {
            None
        };
        if self.effective_model_id(&current_lexicon, current_neural.as_deref()) != model_id
            || self.embedder_dimensions_for(current_neural.as_deref()) != expected_dims
        {
            return Ok(SemanticSyncResult::default());
        }
        if encoded_rows.is_empty()
            && current_keys.is_empty()
            && !self.has_pool().await
            && !self.path.exists()
        {
            return Ok(SemanticSyncResult::default());
        }

        let pool = self
            .pool()
            .await
            .map_err(|_| "Unable to open the local semantic index cache.".to_owned())?;
        let result = self
            .apply_sync_transaction(
                &pool,
                &scope_key,
                &model_id,
                encoded_rows,
                &current_keys,
                skipped_tables,
            )
            .await?;

        if result.indexed_tables > 0 || result.removed_tables > 0 {
            let cached = self
                .load_scope_from_db(&scope_key, &model_id, expected_dims, generation)
                .await
                .ok()
                .flatten();
            self.scopes.write().await.update(scope_key, cached);
        }
        Ok(result)
    }

    fn build_encoded_row(
        table_key: String,
        doc_text: &str,
        fingerprint: String,
        vector: &[f32],
        expected_dims: usize,
        lexicon: &ConceptLexicon,
    ) -> Result<EncodedTableRow, String> {
        if vector.len() != expected_dims {
            return Err("Semantic embedder returned an unexpected vector dimension.".to_owned());
        }
        let dims = i64::try_from(vector.len())
            .map_err(|_| "Semantic vector dimension overflow.".to_owned())?;
        let vector_blob = encode_vector(vector);
        let features = extract_features_with_lexicon(doc_text, lexicon);
        let terms_json = serde_json::to_string(&features.bm25_terms())
            .map_err(|_| "Unable to encode semantic terms.".to_owned())?;
        let concepts_json = serde_json::to_string(&features.sorted_concepts())
            .map_err(|_| "Unable to encode semantic concepts.".to_owned())?;
        Ok(EncodedTableRow {
            table_key,
            fingerprint,
            dims,
            vector_blob,
            terms_json,
            concepts_json,
        })
    }

    async fn encode_pending_docs(
        &self,
        pending_docs: Vec<(String, String, String)>,
        expected_dims: usize,
        lexicon: &Arc<ConceptLexicon>,
        neural: Option<Arc<LazyNeuralEmbedder>>,
        generation: u64,
    ) -> Result<Option<Vec<EncodedTableRow>>, String> {
        if let Some(neural_embedder) = neural {
            let lexicon_clone = Arc::clone(lexicon);
            let state = Arc::clone(&self.state);
            tokio::task::spawn_blocking(move || {
                let mut rows = Vec::with_capacity(pending_docs.len());
                for (table_key, doc_text, fingerprint) in pending_docs {
                    if unpack_generation(state.load(Ordering::Acquire)) != Some(generation) {
                        return Ok(None);
                    }
                    let vector = neural_embedder.embed_document(&doc_text)?;
                    rows.push(Self::build_encoded_row(
                        table_key,
                        &doc_text,
                        fingerprint,
                        &vector,
                        expected_dims,
                        &lexicon_clone,
                    )?);
                }
                Ok::<_, String>(Some(rows))
            })
            .await
            .map_err(|_| "Local neural indexing task aborted.".to_owned())?
        } else {
            let mut rows = Vec::with_capacity(pending_docs.len());
            for (table_key, doc_text, fingerprint) in pending_docs {
                if self.generation() != Some(generation) {
                    return Ok(None);
                }
                let vector = self.embed_text_non_neural(&doc_text, lexicon);
                rows.push(Self::build_encoded_row(
                    table_key,
                    &doc_text,
                    fingerprint,
                    &vector,
                    expected_dims,
                    lexicon,
                )?);
            }
            Ok(Some(rows))
        }
    }

    async fn apply_sync_transaction(
        &self,
        pool: &SqlitePool,
        scope_key: &str,
        model_id: &str,
        encoded_rows: Vec<EncodedTableRow>,
        current_keys: &HashSet<String>,
        skipped_tables: u64,
    ) -> Result<SemanticSyncResult, String> {
        let existing_keys: Vec<String> =
            sqlx::query_scalar("SELECT table_key FROM semantic_table_vectors WHERE scope_key = ?")
                .bind(scope_key)
                .fetch_all(pool)
                .await
                .map_err(|_| "Unable to read existing semantic index entries.".to_owned())?;

        let now = chrono::Utc::now().timestamp_millis();
        let mut tx = pool
            .begin()
            .await
            .map_err(|_| "Unable to begin semantic index update.".to_owned())?;

        let mut indexed_tables = 0_u64;
        let mut removed_tables = 0_u64;

        for EncodedTableRow {
            table_key,
            fingerprint,
            dims,
            vector_blob,
            terms_json,
            concepts_json,
        } in encoded_rows
        {
            sqlx::query(
                "INSERT INTO semantic_table_vectors
                 (scope_key, table_key, model_id, fingerprint, dimensions, vector_blob, terms_json, concepts_json, updated_at_ms)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(scope_key, table_key) DO UPDATE SET
                   model_id = excluded.model_id,
                   fingerprint = excluded.fingerprint,
                   dimensions = excluded.dimensions,
                   vector_blob = excluded.vector_blob,
                   terms_json = excluded.terms_json,
                   concepts_json = excluded.concepts_json,
                   updated_at_ms = excluded.updated_at_ms",
            )
            .bind(scope_key)
            .bind(&table_key)
            .bind(model_id)
            .bind(&fingerprint)
            .bind(dims)
            .bind(&vector_blob)
            .bind(&terms_json)
            .bind(&concepts_json)
            .bind(now)
            .execute(&mut *tx)
            .await
            .map_err(|_| "Unable to write semantic vector entry.".to_owned())?;

            indexed_tables += 1;
        }

        for old_key in existing_keys {
            if !current_keys.contains(&old_key) {
                removed_tables += sqlx::query(
                    "DELETE FROM semantic_table_vectors WHERE scope_key = ? AND table_key = ?",
                )
                .bind(scope_key)
                .bind(&old_key)
                .execute(&mut *tx)
                .await
                .map_err(|_| "Unable to prune removed semantic table entry.".to_owned())?
                .rows_affected();
            }
        }

        tx.commit()
            .await
            .map_err(|_| "Unable to commit semantic index update.".to_owned())?;

        Ok(SemanticSyncResult {
            indexed_tables,
            skipped_tables,
            removed_tables,
        })
    }

    pub(crate) async fn search(
        &self,
        store: &LocalSnapshotStore,
        input: SemanticSearchInput,
    ) -> Result<Vec<SemanticRecallHit>, sqlx::Error> {
        let timeout = if self.custom_embedder.is_none() && self.active_neural().is_some() {
            NEURAL_SEARCH_TIMEOUT
        } else {
            SEARCH_TIMEOUT
        };
        self.search_with_timeout(store, input, timeout).await
    }

    async fn embed_query_with_budget(
        &self,
        query: &str,
        lexicon: &ConceptLexicon,
        neural: Option<Arc<LazyNeuralEmbedder>>,
        started: Instant,
        timeout: Duration,
    ) -> Option<Vec<f32>> {
        if let Some(neural_embedder) = neural {
            let remaining = timeout.checked_sub(started.elapsed())?;
            let query_owned = query.to_owned();
            let handle =
                tokio::task::spawn_blocking(move || neural_embedder.embed_query(&query_owned));
            match tokio::time::timeout(remaining, handle).await {
                Ok(Ok(Ok(vec))) => Some(vec),
                _ => None,
            }
        } else {
            Some(self.embed_text_non_neural(query, lexicon))
        }
    }

    async fn resolve_cached_scope(
        &self,
        scope_key: &str,
        model_id: &str,
        expected_dims: usize,
        generation: u64,
        started: Instant,
        timeout: Duration,
    ) -> Option<Arc<CachedScope>> {
        let scope_version = {
            let cache = self.scopes.read().await;
            if let Some(scope) = cache
                .entries
                .get(scope_key)
                .filter(|scope| scope.model_id == model_id && scope.generation == generation)
            {
                return Some(Arc::clone(scope));
            }
            cache.version(scope_key)
        };
        let remaining = timeout.checked_sub(started.elapsed())?;
        let loaded = tokio::time::timeout(
            remaining,
            self.load_scope_from_db(scope_key, model_id, expected_dims, generation),
        )
        .await
        .ok()?
        .ok()??;
        if !loaded.entries.is_empty() {
            let mut cache = self.scopes.write().await;
            if self.generation() == Some(generation) && cache.version(scope_key) == scope_version {
                cache
                    .entries
                    .insert(scope_key.to_owned(), Arc::clone(&loaded));
            }
        }
        Some(loaded)
    }

    #[allow(clippy::too_many_lines)]
    async fn search_with_timeout(
        &self,
        store: &LocalSnapshotStore,
        input: SemanticSearchInput,
        timeout: Duration,
    ) -> Result<Vec<SemanticRecallHit>, sqlx::Error> {
        let Some(generation) = self.generation() else {
            return Ok(Vec::new());
        };
        let limit = input
            .limit
            .unwrap_or(DEFAULT_SEARCH_LIMIT)
            .min(MAX_SEARCH_LIMIT);
        let trimmed = input.query.trim();
        if limit == 0 || trimmed.chars().count() < 2 {
            return Ok(Vec::new());
        }
        let query: String = trimmed.chars().take(MAX_QUERY_CHARS).collect();

        let started = Instant::now();
        let Some(remaining) = timeout.checked_sub(started.elapsed()) else {
            return Ok(Vec::new());
        };
        let latest_id =
            match tokio::time::timeout(remaining, store.list_recent_snapshot_ids(input.source_id))
                .await
            {
                Ok(Ok(ids)) => ids.into_iter().next(),
                _ => return Ok(Vec::new()),
            };
        if latest_id != Some(input.snapshot_id) {
            return Ok(Vec::new());
        }

        let Some(remaining) = timeout.checked_sub(started.elapsed()) else {
            return Ok(Vec::new());
        };
        let Ok(Some(scope_key)) =
            tokio::time::timeout(remaining, Self::resolve_scope(store, input.source_id)).await
        else {
            return Ok(Vec::new());
        };

        let mut lexicon = self.active_lexicon();
        let mut neural = self
            .custom_embedder
            .is_none()
            .then(|| self.active_neural())
            .flatten();
        let mut is_neural = neural.is_some();
        let model_id = self.effective_model_id(&lexicon, neural.as_deref());
        let expected_dims = self.embedder_dimensions_for(neural.as_deref());

        let mut scope = self
            .resolve_cached_scope(
                &scope_key,
                &model_id,
                expected_dims,
                generation,
                started,
                timeout,
            )
            .await;

        // When a newly activated downloaded/neural model has 0 rows in SQLite (rebuild pending or
        // in progress), fall back transparently to existing builtin vectors for this search call so
        // semantic recall never drops out before the new model's sync transaction commits.
        let needs_builtin_fallback = self.custom_embedder.is_none()
            && model_id != BUILTIN_MODEL_ID
            && scope.as_ref().is_none_or(|s| s.entries.is_empty());
        if needs_builtin_fallback
            && let Some(remaining) = timeout.checked_sub(started.elapsed())
            && let Ok(Ok(Some(builtin_scope))) = tokio::time::timeout(
                remaining,
                self.load_scope_from_db(
                    &scope_key,
                    BUILTIN_MODEL_ID,
                    BUILTIN_DIMENSIONS,
                    generation,
                ),
            )
            .await
            && !builtin_scope.entries.is_empty()
        {
            scope = Some(builtin_scope);
            lexicon = ConceptLexicon::builtin();
            neural = None;
            is_neural = false;
        }

        let Some(scope) = scope else {
            return Ok(Vec::new());
        };
        if scope.entries.is_empty() || started.elapsed() > timeout {
            return Ok(Vec::new());
        }

        let Some(query_vec) = self
            .embed_query_with_budget(&query, &lexicon, neural, started, timeout)
            .await
        else {
            return Ok(Vec::new());
        };
        if started.elapsed() > timeout {
            return Ok(Vec::new());
        }
        let query_features = extract_features_with_lexicon(&query, &lexicon);
        let query_terms = query_features.bm25_terms();
        let query_concepts: HashSet<&str> =
            query_features.concepts.keys().map(String::as_str).collect();
        let cosine_threshold = if is_neural {
            NEURAL_COSINE_THRESHOLD
        } else {
            COSINE_THRESHOLD
        };

        Ok(rank_hybrid_candidates(
            &scope,
            &query_vec,
            &query_terms,
            &query_concepts,
            cosine_threshold,
            limit,
            started,
            timeout,
        ))
    }
}

struct CandidateScore {
    index: usize,
    cosine: f32,
    bm25: f64,
    concept_overlap: usize,
}

fn assign_ranks(
    candidates: &[CandidateScore],
    scope: &CachedScope,
    metric: impl Fn(&CandidateScore) -> f64,
) -> Vec<Option<usize>> {
    let mut order: Vec<usize> = (0..candidates.len())
        .filter(|&i| metric(&candidates[i]) > 0.0)
        .collect();
    order.sort_unstable_by(|&a, &b| {
        metric(&candidates[b])
            .total_cmp(&metric(&candidates[a]))
            .then_with(|| {
                scope.entries[candidates[a].index]
                    .table_key
                    .cmp(&scope.entries[candidates[b].index].table_key)
            })
    });
    let mut ranks = vec![None; candidates.len()];
    for (rank_zero, &cand_idx) in order.iter().enumerate() {
        ranks[cand_idx] = Some(rank_zero + 1);
    }
    ranks
}

#[allow(clippy::too_many_arguments)]
fn rank_hybrid_candidates(
    scope: &CachedScope,
    query_vec: &[f32],
    query_terms: &HashMap<String, u16>,
    query_concepts: &HashSet<&str>,
    cosine_threshold: f32,
    limit: usize,
    started: Instant,
    timeout: Duration,
) -> Vec<SemanticRecallHit> {
    let total_docs = scope.entries.len();
    let mut candidates: Vec<CandidateScore> = Vec::new();

    for (index, entry) in scope.entries.iter().enumerate() {
        if index.trailing_zeros() >= 6 && started.elapsed() > timeout {
            return Vec::new();
        }
        let cosine = dot_product(query_vec, &entry.vector);
        let concept_overlap = entry
            .concepts
            .iter()
            .filter(|concept| query_concepts.contains(concept.as_str()))
            .count();
        let bm25 = compute_bm25(
            query_terms,
            &entry.term_freqs,
            entry.doc_len,
            scope.avg_doc_len,
            total_docs,
            &scope.doc_freq,
        );

        let passes = cosine >= cosine_threshold
            || (concept_overlap > 0 && (cosine >= CONCEPT_OVERLAP_MIN_COSINE || bm25 > 0.0))
            || (bm25 >= BM25_FALLBACK_THRESHOLD && cosine >= BM25_FALLBACK_MIN_COSINE);

        if passes {
            candidates.push(CandidateScore {
                index,
                cosine,
                bm25,
                concept_overlap,
            });
        }
    }

    if candidates.is_empty() || started.elapsed() > timeout {
        return Vec::new();
    }

    let dense_rank = assign_ranks(&candidates, scope, |cand| f64::from(cand.cosine));
    let bm25_rank = assign_ranks(&candidates, scope, |cand| cand.bm25);
    if started.elapsed() > timeout {
        return Vec::new();
    }

    // Reciprocal Rank Fusion (k = 60).
    let mut scored: Vec<(usize, f64, usize, f32)> = candidates
        .iter()
        .enumerate()
        .map(|(cand_idx, cand)| {
            #[allow(clippy::cast_precision_loss)]
            let rrf_dense = dense_rank[cand_idx].map_or(0.0, |rank| 1.0 / (RRF_K + rank as f64));
            #[allow(clippy::cast_precision_loss)]
            let rrf_bm25 = bm25_rank[cand_idx].map_or(0.0, |rank| 1.0 / (RRF_K + rank as f64));
            (
                cand.index,
                rrf_dense + rrf_bm25,
                cand.concept_overlap,
                cand.cosine,
            )
        })
        .collect();

    scored.sort_unstable_by(|a, b| {
        b.1.total_cmp(&a.1)
            .then_with(|| b.2.cmp(&a.2))
            .then_with(|| b.3.total_cmp(&a.3))
            .then_with(|| {
                scope.entries[a.0]
                    .table_key
                    .cmp(&scope.entries[b.0].table_key)
            })
    });

    scored
        .into_iter()
        .take(limit)
        .map(|(entry_idx, score, _, _)| SemanticRecallHit {
            table_key: scope.entries[entry_idx].table_key.clone(),
            score,
        })
        .collect()
}

fn compute_bm25(
    query_terms: &HashMap<String, u16>,
    doc_terms: &HashMap<String, u16>,
    doc_len: u32,
    avg_doc_len: f64,
    total_docs: usize,
    doc_freq: &HashMap<String, u32>,
) -> f64 {
    const K1: f64 = 1.2;
    const B: f64 = 0.75;

    if query_terms.is_empty() || doc_terms.is_empty() || total_docs == 0 {
        return 0.0;
    }
    #[allow(clippy::cast_precision_loss)]
    let n = total_docs as f64;
    let dl = f64::from(doc_len);
    let norm = K1 * (1.0 - B + B * (dl / avg_doc_len.max(1.0)));

    let mut score = 0.0_f64;
    for term in query_terms.keys() {
        let Some(&tf_raw) = doc_terms.get(term) else {
            continue;
        };
        let tf = f64::from(tf_raw);
        let df = f64::from(doc_freq.get(term).copied().unwrap_or(1));
        let idf = ((n - df + 0.5) / (df + 0.5) + 1.0).ln();
        let boost = if term.starts_with("@c:") { 1.5 } else { 1.0 };
        score += boost * idf * (tf * (K1 + 1.0)) / (tf + norm);
    }
    score
}

async fn collect_table_documents(
    store: &LocalSnapshotStore,
    snapshot: &DatabaseSnapshot,
) -> Result<Vec<(String, String)>, String> {
    let knowledge_states = store
        .knowledge_states(snapshot.source_id)
        .await
        .map_err(|_| "Unable to read confirmed team notes for semantic indexing.".to_owned())?;
    let domain_groups = store
        .list_domain_groups(snapshot.source_id)
        .await
        .map_err(|_| "Unable to read domain groups for semantic indexing.".to_owned())?;

    let mut notes_by_table: HashMap<ObjectKey, BTreeSet<String>> = HashMap::new();
    for state in knowledge_states {
        if state.source_id != snapshot.source_id || state.status != KnowledgeStatus::Confirmed {
            continue;
        }
        let Some(confirmation) = state.confirmation else {
            continue;
        };
        let text = confirmation.final_text.trim();
        if text.is_empty() {
            continue;
        }
        if let Some(owner) = owning_table(snapshot, &state.object_key) {
            notes_by_table
                .entry(owner)
                .or_default()
                .insert(text.to_owned());
        }
    }

    let mut domains_by_table: HashMap<ObjectKey, BTreeSet<String>> = HashMap::new();
    for group in domain_groups {
        if group.source_id != snapshot.source_id {
            continue;
        }
        let name = group.name.trim();
        if name.is_empty() {
            continue;
        }
        for key in group.table_keys {
            domains_by_table
                .entry(key)
                .or_default()
                .insert(name.to_owned());
        }
    }

    let mut docs = Vec::new();
    for schema in &snapshot.schemas {
        for table in &schema.tables {
            let Some(table_key) = table_key_json(&table.key) else {
                continue;
            };
            let notes: Vec<&str> = notes_by_table
                .get(&table.key)
                .map(|set| set.iter().map(String::as_str).collect())
                .unwrap_or_default();
            let domains: Vec<&str> = domains_by_table
                .get(&table.key)
                .map(|set| set.iter().map(String::as_str).collect())
                .unwrap_or_default();
            let doc = build_table_document(table, &notes, &domains);
            docs.push((table_key, doc));
        }
    }
    Ok(docs)
}

/// Builds structural metadata text for a table without touching any row data:
/// `schema + split table name + table comment + first 24 columns & comments + confirmed notes + domain names`.
fn build_table_document(
    table: &TableDefinition,
    confirmed_notes: &[&str],
    domain_names: &[&str],
) -> String {
    let mut parts: Vec<String> = Vec::new();
    if !table.key.schema.trim().is_empty() {
        parts.push(table.key.schema.trim().to_owned());
    }
    let split_name = split_identifier(&table.key.name);
    if !split_name.is_empty() {
        // Mention primary table name tokens twice so wide tables' 24 columns do not dilute identity.
        parts.push(split_name.clone());
        parts.push(split_name);
    }
    if let Some(comment) = table
        .comment
        .as_deref()
        .map(str::trim)
        .filter(|c| !c.is_empty())
    {
        parts.push(comment.to_owned());
    }
    for note in confirmed_notes {
        parts.push((*note).to_owned());
    }
    for domain in domain_names {
        parts.push((*domain).to_owned());
    }
    for column in table.columns.iter().take(MAX_INDEXED_COLUMNS) {
        let split_col = split_identifier(&column.name);
        if !split_col.is_empty() {
            parts.push(split_col);
        }
        if let Some(comment) = column
            .comment
            .as_deref()
            .map(str::trim)
            .filter(|c| !c.is_empty())
        {
            parts.push(comment.to_owned());
        }
    }
    parts.join("\n")
}

#[tauri::command]
pub(crate) async fn semantic_index_status(
    semantic_index: State<'_, LocalSemanticIndex>,
) -> Result<SemanticIndexStatus, &'static str> {
    Ok(semantic_index.status().await)
}

#[tauri::command]
pub(crate) async fn semantic_index_sync(
    input: SemanticSyncInput,
    state: State<'_, AppState>,
    semantic_index: State<'_, LocalSemanticIndex>,
) -> Result<SemanticSyncResult, String> {
    semantic_index.sync(&state.store, input).await
}

#[tauri::command]
pub(crate) async fn semantic_index_search(
    input: SemanticSearchInput,
    state: State<'_, AppState>,
    semantic_index: State<'_, LocalSemanticIndex>,
) -> Result<Vec<SemanticRecallHit>, &'static str> {
    Ok(semantic_index
        .search(&state.store, input)
        .await
        .unwrap_or_default())
}

#[tauri::command]
pub(crate) async fn semantic_index_clear(
    semantic_index: State<'_, LocalSemanticIndex>,
) -> Result<SemanticIndexStatus, &'static str> {
    semantic_index
        .clear()
        .await
        .map_err(|_| "Unable to clear local semantic index.")?;
    Ok(semantic_index.status().await)
}

#[tauri::command]
pub(crate) async fn semantic_index_redownload(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    semantic_index: State<'_, LocalSemanticIndex>,
) -> Result<SemanticIndexStatus, &'static str> {
    semantic_index.clear_uninstalled_marker().await;
    let (enabled, offline_mode) = match crate::effective_settings(&state.store, None).await {
        Ok(effective) => (
            effective.app.privacy.local_semantic_search,
            effective.app.privacy.offline_mode,
        ),
        Err(_) => (semantic_index.generation().is_some(), true),
    };
    if enabled && !offline_mode {
        crate::local_semantic_pack::trigger_forced_redownload(app.clone());
    }
    let status = semantic_index.status().await;
    let _ = app.emit(STATUS_CHANGED_EVENT, &status);
    Ok(status)
}

#[tauri::command]
pub(crate) async fn semantic_index_uninstall_pack(
    app: tauri::AppHandle,
    semantic_index: State<'_, LocalSemanticIndex>,
) -> Result<SemanticIndexStatus, &'static str> {
    let status = semantic_index
        .uninstall_pack()
        .await
        .map_err(|_| "Unable to uninstall local semantic pack.")?;
    let _ = app.emit(STATUS_CHANGED_EVENT, &status);
    Ok(status)
}

#[cfg(test)]
mod tests {
    use super::*;
    use schema_model::{
        ColumnDefinition, ConnectionSecurity, DataSourceProfile, DatabaseInfo, DatabaseType,
        SchemaDefinition, SslMode,
    };
    use semantic_model::{
        DomainGroup,
        knowledge::{KnowledgeBasis, KnowledgeOrigin, annotation_version},
    };

    impl LocalSemanticIndex {
        // Exercise ranking even if a busy runner spends the interactive budget
        // scheduling SQLite. The hard deadline has its own zero-budget test.
        pub(crate) async fn search_for_recall(
            &self,
            store: &LocalSnapshotStore,
            input: SemanticSearchInput,
        ) -> Result<Vec<SemanticRecallHit>, sqlx::Error> {
            self.search_with_timeout(store, input, Duration::from_secs(2))
                .await
        }
    }

    fn make_profile(database: &str) -> DataSourceProfile {
        let now = chrono::Utc::now();
        DataSourceProfile {
            id: Uuid::new_v4(),
            display_name: format!("test-{database}"),
            host: "127.0.0.1".into(),
            port: 5432,
            database: database.into(),
            username: "reader".into(),
            database_type: DatabaseType::PostgreSql,
            ssl_mode: SslMode::Disable,
            security: ConnectionSecurity::default(),
            sqlite: None,
            connection_sync: None,
            server_source_id: None,
            environment: None,
            read_only_lock: false,
            created_at: now,
            updated_at: now,
        }
    }

    fn make_column(name: &str, ordinal: i32, comment: Option<&str>) -> ColumnDefinition {
        ColumnDefinition {
            name: name.into(),
            ordinal_position: ordinal,
            formatted_type: "text".into(),
            type_schema: "pg_catalog".into(),
            type_name: "text".into(),
            nullable: true,
            default_value: None,
            identity: None,
            generated: false,
            comment: comment.map(ToOwned::to_owned),
        }
    }

    fn make_table(
        name: &str,
        comment: Option<&str>,
        columns: &[(&str, Option<&str>)],
    ) -> TableDefinition {
        let mut table = TableDefinition::empty("public", name);
        table.comment = comment.map(ToOwned::to_owned);
        table.columns = columns
            .iter()
            .enumerate()
            .map(|(i, (col_name, col_comment))| {
                make_column(col_name, i32::try_from(i + 1).unwrap(), *col_comment)
            })
            .collect();
        table
    }

    fn make_snapshot(source_id: Uuid, tables: Vec<TableDefinition>) -> DatabaseSnapshot {
        let mut snapshot = DatabaseSnapshot::new(
            source_id,
            DatabaseInfo {
                name: "commerce".into(),
                database_type: DatabaseType::PostgreSql,
                version: "17".into(),
            },
            vec![SchemaDefinition {
                name: "public".into(),
                tables,
                views: Vec::new(),
                enums: Vec::new(),
                programs: Vec::new(),
                dependencies: Vec::new(),
                sequences: Vec::new(),
                custom_types: Vec::new(),
                extensions: Vec::new(),
            }],
        );
        snapshot.canonicalize().unwrap();
        snapshot
    }

    fn business_tables() -> Vec<TableDefinition> {
        vec![
            make_table(
                "influencer_sale_goods",
                None,
                &[
                    ("id", None),
                    ("influencer_id", None),
                    ("sku_id", None),
                    ("gmv_cents", None),
                    ("created_at", None),
                ],
            ),
            make_table(
                "customer_ticket",
                None,
                &[
                    ("id", None),
                    ("customer_id", None),
                    ("subject", None),
                    ("priority", None),
                    ("status", None),
                ],
            ),
            make_table(
                "payout_record",
                None,
                &[
                    ("id", None),
                    ("merchant_id", None),
                    ("amount_cents", None),
                    ("settled_at", None),
                    ("status", None),
                ],
            ),
            make_table(
                "warehouse_shipment",
                None,
                &[
                    ("id", None),
                    ("waybill_no", None),
                    ("carrier_code", None),
                    ("delivered_at", None),
                ],
            ),
            make_table(
                "system_audit_log",
                None,
                &[
                    ("id", None),
                    ("actor_id", None),
                    ("action", None),
                    ("ip_address", None),
                    ("created_at", None),
                ],
            ),
        ]
    }

    #[test]
    fn bilingual_embedder_is_deterministic_128d_l2_normalized_and_covers_40_plus_concepts() {
        assert!(CONCEPT_CLUSTERS.len() >= 40);
        let embedder = BilingualLocalEmbedder;
        assert_eq!(embedder.model_id(), "bilingual-hybrid-v1");
        assert_eq!(embedder.dimensions(), 128);

        let v1 = embedder.embed("达人商品");
        let v2 = embedder.embed("达人商品");
        assert_eq!(v1.len(), 128);
        assert_eq!(v1, v2);
        let norm: f32 = v1.iter().map(|x| x * x).sum::<f32>().sqrt();
        assert!((norm - 1.0).abs() < 1e-4);

        let en_vec = embedder.embed("influencer sale goods");
        let unrelated = embedder.embed("system audit log");
        let sim_related = dot_product(&v1, &en_vec);
        let sim_unrelated = dot_product(&v1, &unrelated);
        assert!(
            sim_related > 0.45,
            "expected high cross-lingual similarity, got {sim_related}"
        );
        assert!(
            sim_related > sim_unrelated + 0.35,
            "expected related ({sim_related}) >> unrelated ({sim_unrelated})"
        );
    }

    #[tokio::test]
    async fn cold_start_chinese_business_terms_recall_expected_english_tables() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let profile = make_profile("commerce");
        store.save_data_source(&profile).await.unwrap();
        let snapshot = make_snapshot(profile.id, business_tables());
        store.save_captured_snapshot(&snapshot).await.unwrap();

        let index = LocalSemanticIndex::new(dir.path(), true);
        let sync = index
            .sync(
                &store,
                SemanticSyncInput {
                    source_id: profile.id,
                    snapshot_id: snapshot.id,
                },
            )
            .await
            .unwrap();
        assert_eq!(
            sync,
            SemanticSyncResult {
                indexed_tables: 5,
                skipped_tables: 0,
                removed_tables: 0,
            }
        );

        let cases = [
            ("达人商品", r#"["public","influencer_sale_goods"]"#),
            ("客诉", r#"["public","customer_ticket"]"#),
            ("提现", r#"["public","payout_record"]"#),
            ("物流发货", r#"["public","warehouse_shipment"]"#),
            ("审计日志", r#"["public","system_audit_log"]"#),
        ];

        for (query, expected_top) in cases {
            let hits = index
                .search_for_recall(
                    &store,
                    SemanticSearchInput {
                        source_id: profile.id,
                        snapshot_id: snapshot.id,
                        query: query.into(),
                        limit: Some(5),
                    },
                )
                .await
                .unwrap();
            assert!(
                !hits.is_empty(),
                "expected semantic recall hit for query '{query}'"
            );
            assert_eq!(
                hits[0].table_key, expected_top,
                "query '{query}' ranked {hits:?} instead of {expected_top}"
            );
        }

        // Unrelated query must be filtered out as noise.
        let noise = index
            .search_for_recall(
                &store,
                SemanticSearchInput {
                    source_id: profile.id,
                    snapshot_id: snapshot.id,
                    query: "天文望远镜星云".into(),
                    limit: Some(5),
                },
            )
            .await
            .unwrap();
        assert!(
            noise.is_empty(),
            "expected empty noise results, got {noise:?}"
        );

        // Verify WAL mode on the dedicated semantic SQLite cache.
        let mode: String = sqlx::query_scalar("PRAGMA journal_mode")
            .fetch_one(&index.pool().await.unwrap())
            .await
            .unwrap();
        assert_eq!(mode, "wal");
    }

    #[tokio::test]
    async fn incremental_fingerprint_skips_unchanged_tables_updates_changed_and_prunes_deleted() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let profile = make_profile("incremental");
        store.save_data_source(&profile).await.unwrap();

        let snap1 = make_snapshot(
            profile.id,
            vec![
                make_table("customer_ticket", None, &[("id", None)]),
                make_table("payout_record", None, &[("id", None)]),
                make_table("legacy_temp", None, &[("id", None)]),
            ],
        );
        store.save_captured_snapshot(&snap1).await.unwrap();

        let index = LocalSemanticIndex::new(dir.path(), true);
        let first = index
            .sync(
                &store,
                SemanticSyncInput {
                    source_id: profile.id,
                    snapshot_id: snap1.id,
                },
            )
            .await
            .unwrap();
        assert_eq!(first.indexed_tables, 3);
        assert_eq!(first.skipped_tables, 0);
        assert_eq!(first.removed_tables, 0);

        // Re-syncing identical snapshot skips all 3 tables.
        let second = index
            .sync(
                &store,
                SemanticSyncInput {
                    source_id: profile.id,
                    snapshot_id: snap1.id,
                },
            )
            .await
            .unwrap();
        assert_eq!(second.indexed_tables, 0);
        assert_eq!(second.skipped_tables, 3);
        assert_eq!(second.removed_tables, 0);

        // New snapshot: customer_ticket unchanged, payout_record comment changed, legacy_temp removed.
        let mut snap2 = make_snapshot(
            profile.id,
            vec![
                make_table("customer_ticket", None, &[("id", None)]),
                make_table("payout_record", Some("商家打款结算流水"), &[("id", None)]),
            ],
        );
        snap2.captured_at = snap1.captured_at + chrono::Duration::seconds(5);
        store.save_captured_snapshot(&snap2).await.unwrap();

        let third = index
            .sync(
                &store,
                SemanticSyncInput {
                    source_id: profile.id,
                    snapshot_id: snap2.id,
                },
            )
            .await
            .unwrap();
        assert_eq!(third.indexed_tables, 1);
        assert_eq!(third.skipped_tables, 1);
        assert_eq!(third.removed_tables, 1);

        let status = index.status().await;
        assert_eq!(status.indexed_tables, 2);
        assert!(status.storage_bytes > 0);
    }

    #[tokio::test]
    async fn rejects_historical_snapshots_on_sync_and_search() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let profile = make_profile("history_guard");
        store.save_data_source(&profile).await.unwrap();

        let snap1 = make_snapshot(
            profile.id,
            vec![make_table("customer_ticket", None, &[("id", None)])],
        );
        store.save_captured_snapshot(&snap1).await.unwrap();

        let mut snap2 = make_snapshot(
            profile.id,
            vec![make_table("payout_record", None, &[("id", None)])],
        );
        snap2.captured_at = snap1.captured_at + chrono::Duration::seconds(5);
        store.save_captured_snapshot(&snap2).await.unwrap();

        let index = LocalSemanticIndex::new(dir.path(), true);

        // Syncing historical snapshot must be rejected without creating cache DB.
        assert!(
            index
                .sync(
                    &store,
                    SemanticSyncInput {
                        source_id: profile.id,
                        snapshot_id: snap1.id,
                    },
                )
                .await
                .is_err()
        );
        assert!(!dir.path().join(DB_FILENAME).exists());

        // Sync latest snapshot succeeds.
        index
            .sync(
                &store,
                SemanticSyncInput {
                    source_id: profile.id,
                    snapshot_id: snap2.id,
                },
            )
            .await
            .unwrap();

        // Searching against historical snapshot returns empty.
        let hist_hits = index
            .search_for_recall(
                &store,
                SemanticSearchInput {
                    source_id: profile.id,
                    snapshot_id: snap1.id,
                    query: "提现".into(),
                    limit: Some(5),
                },
            )
            .await
            .unwrap();
        assert!(hist_hits.is_empty());

        // Searching against latest snapshot succeeds.
        let latest_hits = index
            .search_for_recall(
                &store,
                SemanticSearchInput {
                    source_id: profile.id,
                    snapshot_id: snap2.id,
                    query: "提现".into(),
                    limit: Some(5),
                },
            )
            .await
            .unwrap();
        assert_eq!(latest_hits.len(), 1);
        assert_eq!(latest_hits[0].table_key, r#"["public","payout_record"]"#);
    }

    #[tokio::test]
    async fn disabled_mode_never_creates_file_and_clear_physically_deletes_cache() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join(DB_FILENAME);
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let profile = make_profile("privacy_test");
        store.save_data_source(&profile).await.unwrap();
        let snapshot = make_snapshot(profile.id, business_tables());
        store.save_captured_snapshot(&snapshot).await.unwrap();

        // Starts disabled: status, sync, search, clear must never create the SQLite file.
        let index = LocalSemanticIndex::new(dir.path(), false);
        let status = index.status().await;
        assert!(!status.enabled);
        assert!(status.installed);
        assert_eq!(status.model_id, BUILTIN_MODEL_ID);
        assert_eq!(status.indexed_tables, 0);
        assert_eq!(status.storage_bytes, 0);
        assert!(!db_path.exists());

        let sync = index
            .sync(
                &store,
                SemanticSyncInput {
                    source_id: profile.id,
                    snapshot_id: snapshot.id,
                },
            )
            .await
            .unwrap();
        assert_eq!(sync, SemanticSyncResult::default());
        assert!(!db_path.exists());

        let hits = index
            .search(
                &store,
                SemanticSearchInput {
                    source_id: profile.id,
                    snapshot_id: snapshot.id,
                    query: "达人商品".into(),
                    limit: Some(5),
                },
            )
            .await
            .unwrap();
        assert!(hits.is_empty());
        assert!(!db_path.exists());

        // Enable, sync, verify file exists, then disable and verify search stops.
        index.set_enabled(true).await;
        index
            .sync(
                &store,
                SemanticSyncInput {
                    source_id: profile.id,
                    snapshot_id: snapshot.id,
                },
            )
            .await
            .unwrap();
        assert!(db_path.exists());

        index.set_enabled(false).await;
        assert!(
            index
                .search(
                    &store,
                    SemanticSearchInput {
                        source_id: profile.id,
                        snapshot_id: snapshot.id,
                        query: "达人商品".into(),
                        limit: Some(5),
                    },
                )
                .await
                .unwrap()
                .is_empty()
        );

        // Clear physically removes db + sidecars and resets status.
        assert_eq!(index.clear().await.unwrap(), 5);
        assert!(!db_path.exists());
        assert!(!sidecar_path(&db_path, "-wal").exists());
        assert!(!sidecar_path(&db_path, "-shm").exists());
        let cleared_status = index.status().await;
        assert_eq!(cleared_status.indexed_tables, 0);
        assert_eq!(cleared_status.storage_bytes, 0);
    }

    #[tokio::test]
    async fn self_heals_corrupted_sqlite_cache_on_sync_and_clear() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join(DB_FILENAME);
        let wal_path = sidecar_path(&db_path, "-wal");
        let shm_path = sidecar_path(&db_path, "-shm");
        std::fs::write(&db_path, b"corrupted semantic cache").unwrap();
        std::fs::write(&wal_path, b"bad wal").unwrap();
        std::fs::write(&shm_path, b"bad shm").unwrap();

        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let profile = make_profile("heal_test");
        store.save_data_source(&profile).await.unwrap();
        let snapshot = make_snapshot(
            profile.id,
            vec![make_table("payout_record", None, &[("id", None)])],
        );
        store.save_captured_snapshot(&snapshot).await.unwrap();

        let index = LocalSemanticIndex::new(dir.path(), true);
        let res = index
            .sync(
                &store,
                SemanticSyncInput {
                    source_id: profile.id,
                    snapshot_id: snapshot.id,
                },
            )
            .await
            .unwrap();
        assert_eq!(res.indexed_tables, 1);

        let hits = index
            .search_for_recall(
                &store,
                SemanticSearchInput {
                    source_id: profile.id,
                    snapshot_id: snapshot.id,
                    query: "提现".into(),
                    limit: Some(5),
                },
            )
            .await
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].table_key, r#"["public","payout_record"]"#);

        // Re-corrupt on disk after closing pool and verify clear() cleans all files.
        index.close_and_remove_files().await.unwrap();
        std::fs::write(&db_path, b"corrupt again").unwrap();
        std::fs::write(&wal_path, b"bad wal").unwrap();
        std::fs::write(&shm_path, b"bad shm").unwrap();
        assert_eq!(index.clear().await.unwrap(), 0);
        assert!(!db_path.exists());
        assert!(!wal_path.exists());
        assert!(!shm_path.exists());
    }

    #[tokio::test]
    async fn indexes_confirmed_notes_domains_and_caps_columns_at_24_without_row_data() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let profile = make_profile("metadata_only");
        store.save_data_source(&profile).await.unwrap();

        // Build a table with 30 columns: column #25..#30 must NOT enter structural doc.
        let mut cols: Vec<(String, Option<String>)> =
            (1..=24).map(|i| (format!("col_{i}"), None)).collect();
        cols.push((
            "secret_overflow_column_25".into(),
            Some("不应被索引的第25列".into()),
        ));
        let col_refs: Vec<(&str, Option<&str>)> = cols
            .iter()
            .map(|(n, c)| (n.as_str(), c.as_deref()))
            .collect();
        let opaque_table = make_table("t_biz_001", None, &col_refs);
        let table_key = opaque_table.key.clone();
        let snapshot = make_snapshot(profile.id, vec![opaque_table]);
        store
            .save_verified_source(&profile, &snapshot)
            .await
            .unwrap();

        // Add confirmed team note + domain group name.
        let basis = KnowledgeBasis::from_tables(&snapshot, std::slice::from_ref(&table_key), &[]);
        let origin = KnowledgeOrigin {
            kind: "manual".into(),
            request_id: None,
            provider: None,
            model: None,
            generated_at: None,
            evidence: serde_json::json!({}),
        };
        store
            .confirm_knowledge(
                Uuid::new_v4(),
                profile.id,
                &table_key,
                &annotation_version(None),
                &basis,
                "星耀合伙人专属返佣主表",
                &origin,
            )
            .await
            .unwrap();
        store
            .save_domain_group(&DomainGroup {
                id: Uuid::new_v4(),
                source_id: profile.id,
                name: "海外履约中心".into(),
                description: None,
                color: "#3b82f6".into(),
                table_keys: vec![table_key],
                updated_at: chrono::Utc::now(),
            })
            .await
            .unwrap();

        // Verify structural document honors the 24-column cap and includes note + domain.
        let docs = collect_table_documents(&store, &snapshot).await.unwrap();
        assert_eq!(docs.len(), 1);
        assert!(docs[0].1.contains("星耀合伙人专属返佣主表"));
        assert!(docs[0].1.contains("海外履约中心"));
        assert!(docs[0].1.contains("col 24"));
        assert!(!docs[0].1.contains("secret_overflow_column_25"));
        assert!(!docs[0].1.contains("不应被索引的第25列"));

        let index = LocalSemanticIndex::new(dir.path(), true);
        index
            .sync(
                &store,
                SemanticSyncInput {
                    source_id: profile.id,
                    snapshot_id: snapshot.id,
                },
            )
            .await
            .unwrap();

        // Confirmed note recall works even for non-dictionary custom business wording.
        let note_hits = index
            .search_for_recall(
                &store,
                SemanticSearchInput {
                    source_id: profile.id,
                    snapshot_id: snapshot.id,
                    query: "星耀合伙人".into(),
                    limit: Some(5),
                },
            )
            .await
            .unwrap();
        assert_eq!(note_hits.len(), 1);
        assert_eq!(note_hits[0].table_key, r#"["public","t_biz_001"]"#);

        // Domain name recall works.
        let domain_hits = index
            .search_for_recall(
                &store,
                SemanticSearchInput {
                    source_id: profile.id,
                    snapshot_id: snapshot.id,
                    query: "海外履约".into(),
                    limit: Some(5),
                },
            )
            .await
            .unwrap();
        assert_eq!(domain_hits.len(), 1);
        assert_eq!(domain_hits[0].table_key, r#"["public","t_biz_001"]"#);
    }

    #[tokio::test]
    async fn respects_hard_timeout_and_detects_optional_external_pack_dir() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let profile = make_profile("timeout_pack");
        store.save_data_source(&profile).await.unwrap();
        let snapshot = make_snapshot(profile.id, business_tables());
        store.save_captured_snapshot(&snapshot).await.unwrap();

        // External pack manifest inside semantic-packs/ is detected cleanly without creating dir first.
        let pack_dir = dir
            .path()
            .join(PACKS_DIR_NAME)
            .join("multilingual-e5-small");
        std::fs::create_dir_all(&pack_dir).unwrap();
        std::fs::write(pack_dir.join("model.onnx"), b"stub").unwrap();
        std::fs::write(
            pack_dir.join("manifest.json"),
            r#"{"modelId":"multilingual-e5-small-int8","modelFile":"model.onnx"}"#,
        )
        .unwrap();

        let index = LocalSemanticIndex::new(dir.path(), true);
        let status = index.status().await;
        assert!(status.installed);
        assert_eq!(status.model_id, "multilingual-e5-small-int8");

        index
            .sync(
                &store,
                SemanticSyncInput {
                    source_id: profile.id,
                    snapshot_id: snapshot.id,
                },
            )
            .await
            .unwrap();

        // Zero timeout budget must silently return empty Vec without failing.
        let timed_out = index
            .search_with_timeout(
                &store,
                SemanticSearchInput {
                    source_id: profile.id,
                    snapshot_id: snapshot.id,
                    query: "达人商品".into(),
                    limit: Some(5),
                },
                Duration::ZERO,
            )
            .await
            .unwrap();
        assert!(timed_out.is_empty());
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn reload_pack_keeps_builtin_recall_without_caching_empty_scope_until_resync() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let profile = make_profile("pack_upgrade_fallback");
        store.save_data_source(&profile).await.unwrap();
        let snapshot = make_snapshot(profile.id, business_tables());
        store.save_captured_snapshot(&snapshot).await.unwrap();

        let index = LocalSemanticIndex::new(dir.path(), true);
        index
            .sync(
                &store,
                SemanticSyncInput {
                    source_id: profile.id,
                    snapshot_id: snapshot.id,
                },
            )
            .await
            .unwrap();

        let before_hits = index
            .search_for_recall(
                &store,
                SemanticSearchInput {
                    source_id: profile.id,
                    snapshot_id: snapshot.id,
                    query: "达人商品".into(),
                    limit: Some(5),
                },
            )
            .await
            .unwrap();
        assert!(
            before_hits
                .iter()
                .any(|hit| hit.table_key == r#"["public","influencer_sale_goods"]"#),
            "expected builtin recall hit before pack upgrade, got {before_hits:?}"
        );

        // Install a downloaded concept pack into semantic-packs/active/ and hot-reload without
        // re-syncing the snapshot yet.
        let active_dir = dir.path().join(PACKS_DIR_NAME).join("active");
        std::fs::create_dir_all(&active_dir).unwrap();
        let bundle = serde_json::json!({
            "formatVersion": 1,
            "modelId": "downloaded-pack-v2",
            "version": "2.0.0",
            "clusters": [{
                "id": "genomics_custom",
                "zh": ["基因测序"],
                "en": ["genomics"]
            }]
        });
        let pack_bytes = serde_json::to_vec(&bundle).unwrap();
        std::fs::write(active_dir.join("pack.json"), &pack_bytes).unwrap();
        let manifest = serde_json::json!({
            "formatVersion": 1,
            "modelId": "downloaded-pack-v2",
            "version": "2.0.0",
            "sha256": "",
            "bytes": pack_bytes.len(),
        });
        std::fs::write(
            active_dir.join("manifest.json"),
            serde_json::to_vec(&manifest).unwrap(),
        )
        .unwrap();

        assert!(index.reload_pack().await);
        assert_eq!(index.status().await.model_id, "downloaded-pack-v2");

        // Search BEFORE resync MUST still return semantic recall via builtin fallback and MUST NOT
        // cache an empty scope for `downloaded-pack-v2`.
        let fallback_hits = index
            .search_for_recall(
                &store,
                SemanticSearchInput {
                    source_id: profile.id,
                    snapshot_id: snapshot.id,
                    query: "达人商品".into(),
                    limit: Some(5),
                },
            )
            .await
            .unwrap();
        assert!(
            fallback_hits
                .iter()
                .any(|hit| hit.table_key == r#"["public","influencer_sale_goods"]"#),
            "expected builtin fallback recall after reload_pack before resync, got {fallback_hits:?}"
        );
        assert!(
            index.scopes.read().await.entries.is_empty(),
            "must NOT cache an empty CachedScope for the new unindexed model"
        );

        // After resync commits vectors under `downloaded-pack-v2`, search uses the new model and caches it.
        index
            .sync(
                &store,
                SemanticSyncInput {
                    source_id: profile.id,
                    snapshot_id: snapshot.id,
                },
            )
            .await
            .unwrap();
        let after_hits = index
            .search_for_recall(
                &store,
                SemanticSearchInput {
                    source_id: profile.id,
                    snapshot_id: snapshot.id,
                    query: "达人商品".into(),
                    limit: Some(5),
                },
            )
            .await
            .unwrap();
        assert!(
            after_hits
                .iter()
                .any(|hit| hit.table_key == r#"["public","influencer_sale_goods"]"#),
            "expected recall hits after resync under new model, got {after_hits:?}"
        );
        let cached = index.scopes.read().await;
        assert_eq!(cached.entries.len(), 1);
        assert_eq!(
            cached.entries.values().next().unwrap().model_id,
            "downloaded-pack-v2"
        );
    }

    #[tokio::test]
    async fn status_and_uninstall_preserve_not_installed_and_do_not_recreate_cache_file() {
        let dir = tempfile::tempdir().unwrap();
        let index = LocalSemanticIndex::new(dir.path(), true);
        assert!(!index.path.exists());
        let initial = index.status().await;
        assert_eq!(initial.indexed_tables, 0);
        assert!(!index.path.exists());

        index.set_download_state(PackDownloadState::Fallback);
        let after_uninstall = index.uninstall_pack().await.unwrap();
        assert_eq!(after_uninstall.pack_state, SemanticPackState::NotInstalled);
        assert!(!index.path.exists());

        // Even if a stale fallback state were set after uninstall, status must still report NotInstalled.
        index.set_download_state(PackDownloadState::Fallback);
        let status = index.status().await;
        assert_eq!(status.pack_state, SemanticPackState::NotInstalled);
        assert!(!index.path.exists());
    }
}
