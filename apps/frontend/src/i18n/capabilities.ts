import type { CapabilityId, CapabilityTarget, CapabilityStatus } from "../platform/capabilities";
import type { MessageKey } from "./messages";

export const capabilityMessages = {
  "database-connection": {
    "name": "capabilities.databaseConnection.name",
    "category": "capabilities.databaseConnection.category",
    "targets": {
      "desktop-sqlite": "capabilities.sqlite.database-connection.desktop",
      "web-sqlite": "capabilities.sqlite.database-connection.web",
      "desktop-postgres": "capabilities.databaseConnection.desktopPostgres.scope",
      "desktop-mysql": "capabilities.databaseConnection.desktopMysql.scope",
      "web-postgres": "capabilities.databaseConnection.webPostgres.scope",
      "web-mysql": "capabilities.databaseConnection.webPostgres.scope"
    }
  },
  "schema-capture": {
    "name": "capabilities.schemaCapture.name",
    "category": "capabilities.databaseConnection.category",
    "targets": {
      "desktop-sqlite": "capabilities.sqlite.schema-capture.desktop",
      "web-sqlite": "capabilities.sqlite.schema-capture.web",
      "desktop-postgres": "capabilities.schemaCapture.desktopPostgres.scope",
      "desktop-mysql": "capabilities.schemaCapture.desktopMysql.scope",
      "web-postgres": "capabilities.schemaCapture.webPostgres.scope",
      "web-mysql": "capabilities.schemaCapture.webMysql.scope"
    }
  },
  "diagram": {
    "name": "capabilities.diagram.name",
    "category": "capabilities.diagram.category",
    "targets": {
      "desktop-sqlite": "capabilities.sqlite.diagram.desktop",
      "web-sqlite": "capabilities.sqlite.diagram.web",
      "desktop-postgres": "capabilities.diagram.desktopPostgres.scope",
      "desktop-mysql": "capabilities.diagram.desktopPostgres.scope",
      "web-postgres": "capabilities.diagram.desktopPostgres.scope",
      "web-mysql": "capabilities.diagram.desktopPostgres.scope"
    }
  },
  "snapshot-history": {
    "name": "capabilities.snapshotHistory.name",
    "category": "capabilities.snapshotHistory.category",
    "targets": {
      "desktop-sqlite": "capabilities.sqlite.snapshot-history.desktop",
      "web-sqlite": "capabilities.sqlite.snapshot-history.web",
      "desktop-postgres": "capabilities.snapshotHistory.desktopPostgres.scope",
      "desktop-mysql": "capabilities.snapshotHistory.desktopMysql.scope",
      "web-postgres": "capabilities.snapshotHistory.webPostgres.scope",
      "web-mysql": "capabilities.snapshotHistory.webPostgres.scope"
    }
  },
  "comparison-details": {
    "name": "capabilities.comparisonDetails.name",
    "category": "capabilities.snapshotHistory.category",
    "targets": {
      "desktop-sqlite": "capabilities.sqlite.comparison-details.desktop",
      "web-sqlite": "capabilities.sqlite.comparison-details.web",
      "desktop-postgres": "capabilities.comparisonDetails.desktopPostgres.scope",
      "desktop-mysql": "capabilities.comparisonDetails.desktopPostgres.scope",
      "web-postgres": "capabilities.comparisonDetails.webPostgres.scope",
      "web-mysql": "capabilities.comparisonDetails.webPostgres.scope"
    }
  },
  "diagram-export": {
    "name": "capabilities.diagramExport.name",
    "category": "capabilities.diagramExport.category",
    "targets": {
      "desktop-sqlite": "capabilities.sqlite.diagram-export.desktop",
      "web-sqlite": "capabilities.sqlite.diagram-export.web",
      "desktop-postgres": "capabilities.diagramExport.desktopPostgres.scope",
      "desktop-mysql": "capabilities.diagramExport.desktopPostgres.scope",
      "web-postgres": "capabilities.diagramExport.webPostgres.scope",
      "web-mysql": "capabilities.diagramExport.webPostgres.scope"
    }
  },
  "schema-report": {
    "name": "capabilities.schemaReport.name",
    "category": "capabilities.diagramExport.category",
    "targets": {
      "desktop-sqlite": "capabilities.sqlite.schema-report.desktop",
      "web-sqlite": "capabilities.sqlite.schema-report.web",
      "desktop-postgres": "capabilities.schemaReport.desktopPostgres.scope",
      "desktop-mysql": "capabilities.schemaReport.desktopPostgres.scope",
      "web-postgres": "capabilities.schemaReport.webPostgres.scope",
      "web-mysql": "capabilities.schemaReport.webPostgres.scope"
    }
  },
  "offline-viewer": {
    "name": "capabilities.offlineViewer.name",
    "category": "capabilities.diagramExport.category",
    "targets": {
      "desktop-sqlite": "capabilities.sqlite.offline-viewer.desktop",
      "web-sqlite": "capabilities.sqlite.offline-viewer.web",
      "desktop-postgres": "capabilities.offlineViewer.desktopPostgres.scope",
      "desktop-mysql": "capabilities.offlineViewer.desktopMysql.scope",
      "web-postgres": "capabilities.offlineViewer.webPostgres.scope",
      "web-mysql": "capabilities.offlineViewer.webPostgres.scope"
    }
  },
  "semantic-edit": {
    "name": "capabilities.semanticEdit.name",
    "category": "capabilities.semanticEdit.category",
    "targets": {
      "desktop-sqlite": "capabilities.sqlite.semantic-edit.desktop",
      "web-sqlite": "capabilities.sqlite.semantic-edit.web",
      "desktop-postgres": "capabilities.semanticEdit.desktopPostgres.scope",
      "desktop-mysql": "capabilities.semanticEdit.desktopMysql.scope",
      "web-postgres": "capabilities.semanticEdit.webPostgres.scope",
      "web-mysql": "capabilities.semanticEdit.webPostgres.scope"
    }
  },
  "logical-relationships": {
    "name": "capabilities.logicalRelationships.name",
    "category": "capabilities.semanticEdit.category",
    "targets": {
      "desktop-sqlite": "capabilities.sqlite.logical-relationships.desktop",
      "web-sqlite": "capabilities.sqlite.logical-relationships.web",
      "desktop-postgres": "capabilities.logicalRelationships.desktopPostgres.scope",
      "desktop-mysql": "capabilities.logicalRelationships.desktopMysql.scope",
      "web-postgres": "capabilities.logicalRelationships.webPostgres.scope",
      "web-mysql": "capabilities.logicalRelationships.webPostgres.scope"
    }
  },
  "layout-tools": {
    "name": "capabilities.layoutTools.name",
    "category": "capabilities.diagram.category",
    "targets": {
      "desktop-sqlite": "capabilities.sqlite.layout-tools.desktop",
      "web-sqlite": "capabilities.sqlite.layout-tools.web",
      "desktop-postgres": "capabilities.layoutTools.desktopPostgres.scope",
      "desktop-mysql": "capabilities.layoutTools.desktopPostgres.scope",
      "web-postgres": "capabilities.layoutTools.webPostgres.scope",
      "web-mysql": "capabilities.layoutTools.webPostgres.scope"
    }
  },
  "layout-persistence": {
    "name": "capabilities.layoutPersistence.name",
    "category": "capabilities.diagram.category",
    "targets": {
      "desktop-sqlite": "capabilities.sqlite.layout-persistence.desktop",
      "web-sqlite": "capabilities.sqlite.layout-persistence.web",
      "desktop-postgres": "capabilities.layoutPersistence.desktopPostgres.scope",
      "desktop-mysql": "capabilities.layoutPersistence.desktopPostgres.scope",
      "web-postgres": "capabilities.layoutPersistence.webPostgres.scope",
      "web-mysql": "capabilities.layoutPersistence.webPostgres.scope"
    }
  },
  "structure-preflight": {
    "name": "capabilities.structurePreflight.name",
    "category": "capabilities.structurePreflight.category",
    "targets": {
      "desktop-sqlite": "capabilities.sqlite.structure-preflight.desktop",
      "web-sqlite": "capabilities.sqlite.structure-preflight.web",
      "desktop-postgres": "capabilities.structurePreflight.desktopPostgres.scope",
      "desktop-mysql": "capabilities.structurePreflight.desktopMysql.scope",
      "web-postgres": "capabilities.structurePreflight.desktopPostgres.scope",
      "web-mysql": "capabilities.structurePreflight.desktopMysql.scope"
    }
  },
  "preflight-reviews": {
    "name": "capabilities.preflightReviews.name",
    "category": "capabilities.structurePreflight.category",
    "targets": {
      "desktop-sqlite": "capabilities.sqlite.preflight-reviews.desktop",
      "web-sqlite": "capabilities.sqlite.preflight-reviews.web",
      "desktop-postgres": "capabilities.preflightReviews.desktopPostgres.scope",
      "desktop-mysql": "capabilities.preflightReviews.desktopMysql.scope",
      "web-postgres": "capabilities.preflightReviews.webPostgres.scope",
      "web-mysql": "capabilities.preflightReviews.webPostgres.scope"
    }
  },
  "read-only-query": {
    "name": "capabilities.readOnlyQuery.name",
    "category": "capabilities.databaseConnection.category",
    "targets": {
      "desktop-sqlite": "capabilities.sqlite.read-only-query.desktop",
      "web-sqlite": "capabilities.sqlite.read-only-query.web",
      "desktop-postgres": "capabilities.readOnlyQuery.desktopPostgres.scope",
      "desktop-mysql": "capabilities.readOnlyQuery.desktopMysql.scope",
      "web-postgres": "capabilities.readOnlyQuery.webPostgres.scope",
      "web-mysql": "capabilities.readOnlyQuery.webPostgres.scope"
    }
  },
  "controlled-write-sql": {
    "name": "capabilities.controlledWriteSql.name",
    "category": "capabilities.databaseConnection.category",
    "targets": {
      "desktop-sqlite": "capabilities.controlledWriteSql.desktopSqlite.scope",
      "web-sqlite": "capabilities.controlledWriteSql.web.scope",
      "desktop-postgres": "capabilities.controlledWriteSql.desktopPostgres.scope",
      "desktop-mysql": "capabilities.controlledWriteSql.desktopMysql.scope",
      "web-postgres": "capabilities.controlledWriteSql.web.scope",
      "web-mysql": "capabilities.controlledWriteSql.web.scope"
    }
  },
  "data-export": {
    "name": "capabilities.dataExport.name",
    "category": "capabilities.databaseConnection.category",
    "targets": {
      "desktop-sqlite": "capabilities.dataExport.desktop",
      "web-sqlite": "capabilities.dataExport.web",
      "desktop-postgres": "capabilities.dataExport.postgres",
      "desktop-mysql": "capabilities.dataExport.desktop",
      "web-postgres": "capabilities.dataExport.web",
      "web-mysql": "capabilities.dataExport.web"
    }
  },
  "database-workbench": {
    "name": "capabilities.databaseWorkbench.name",
    "category": "capabilities.databaseConnection.category",
    "targets": {
      "desktop-sqlite": "capabilities.databaseWorkbench.desktop.scope",
      "web-sqlite": "capabilities.databaseWorkbench.web.scope",
      "desktop-postgres": "capabilities.databaseWorkbench.desktop.scope",
      "desktop-mysql": "capabilities.databaseWorkbench.desktop.scope",
      "web-postgres": "capabilities.databaseWorkbench.web.scope",
      "web-mysql": "capabilities.databaseWorkbench.web.scope"
    }
  },
  "event-trigger": {
    "name": "capabilities.eventTrigger.name",
    "category": "capabilities.databaseConnection.category",
    "targets": {
      "desktop-sqlite": "capabilities.sqlite.event-trigger.desktop",
      "web-sqlite": "capabilities.sqlite.event-trigger.web",
      "desktop-postgres": "capabilities.eventTrigger.desktopPostgres.scope",
      "desktop-mysql": "capabilities.eventTrigger.desktopMysql.scope",
      "web-postgres": "capabilities.databaseConnection.webPostgres.scope",
      "web-mysql": "capabilities.databaseConnection.webPostgres.scope"
    }
  },
  "ai-explanation": {
    "name": "capabilities.aiExplanation.name",
    "category": "capabilities.aiExplanation.category",
    "targets": {
      "desktop-sqlite": "capabilities.sqlite.ai-explanation.desktop",
      "web-sqlite": "capabilities.sqlite.ai-explanation.web",
      "desktop-postgres": "capabilities.aiExplanation.desktopPostgres.scope",
      "desktop-mysql": "capabilities.aiExplanation.desktopMysql.scope",
      "web-postgres": "capabilities.aiExplanation.webPostgres.scope",
      "web-mysql": "capabilities.aiExplanation.webPostgres.scope"
    }
  },
  "git-workspace": {
    "name": "capabilities.gitWorkspace.name",
    "category": "capabilities.aiExplanation.category",
    "targets": {
      "desktop-sqlite": "capabilities.sqlite.git-workspace.desktop",
      "web-sqlite": "capabilities.sqlite.git-workspace.web",
      "desktop-postgres": "capabilities.gitWorkspace.desktopPostgres.scope",
      "desktop-mysql": "capabilities.gitWorkspace.desktopMysql.scope",
      "web-postgres": "capabilities.databaseConnection.webPostgres.scope",
      "web-mysql": "capabilities.databaseConnection.webPostgres.scope"
    }
  },
  "cloud-publish": {
    "name": "capabilities.cloudPublish.name",
    "category": "capabilities.aiExplanation.category",
    "targets": {
      "desktop-sqlite": "capabilities.sqlite.cloud-publish.desktop",
      "web-sqlite": "capabilities.sqlite.cloud-publish.web",
      "desktop-postgres": "capabilities.cloudPublish.desktopPostgres.scope",
      "desktop-mysql": "capabilities.cloudPublish.desktopMysql.scope",
      "web-postgres": "capabilities.cloudPublish.webPostgres.scope",
      "web-mysql": "capabilities.cloudPublish.webPostgres.scope"
    }
  },
  "shared-view": {
    "name": "capabilities.sharedView.name",
    "category": "capabilities.diagramExport.category",
    "targets": {
      "desktop-sqlite": "capabilities.sqlite.shared-view.desktop",
      "web-sqlite": "capabilities.sqlite.shared-view.web",
      "desktop-postgres": "capabilities.sharedView.desktopPostgres.scope",
      "desktop-mysql": "capabilities.sharedView.desktopPostgres.scope",
      "web-postgres": "capabilities.sharedView.webPostgres.scope",
      "web-mysql": "capabilities.sharedView.webPostgres.scope"
    }
  },
  "portable-backup": {
    "name": "capabilities.portableBackup.name",
    "category": "capabilities.diagramExport.category",
    "targets": {
      "desktop-sqlite": "capabilities.sqlite.portable-backup.desktop",
      "web-sqlite": "capabilities.sqlite.portable-backup.web",
      "desktop-postgres": "capabilities.portableBackup.desktopPostgres.scope",
      "desktop-mysql": "capabilities.portableBackup.desktopMysql.scope",
      "web-postgres": "capabilities.databaseConnection.webPostgres.scope",
      "web-mysql": "capabilities.databaseConnection.webPostgres.scope"
    }
  },
  "ddl-import": {
    "name": "capabilities.ddlImport.name",
    "category": "capabilities.databaseConnection.category",
    "targets": {
      "desktop-sqlite": "capabilities.sqlite.ddl-import.desktop",
      "web-sqlite": "capabilities.sqlite.ddl-import.web",
      "desktop-postgres": "capabilities.ddlImport.desktopPostgres.scope",
      "desktop-mysql": "capabilities.ddlImport.desktopMysql.scope",
      "web-postgres": "capabilities.ddlImport.webPostgres.scope",
      "web-mysql": "capabilities.ddlImport.webMysql.scope"
    }
  },
  "table-data-edit": {
    "name": "capabilities.tableEdit.name",
    "category": "capabilities.databaseConnection.category",
    "targets": {
      "desktop-sqlite": "capabilities.tableEdit.sqlite",
      "web-sqlite": "capabilities.tableEdit.other",
      "desktop-postgres": "capabilities.tableEdit.postgres",
      "desktop-mysql": "capabilities.tableEdit.mysql",
      "web-postgres": "capabilities.tableEdit.other",
      "web-mysql": "capabilities.tableEdit.other"
    }
  },
  "physical-edit": {
    "name": "capabilities.physicalEdit.name",
    "category": "capabilities.databaseConnection.category",
    "targets": {
      "desktop-sqlite": "capabilities.sqlite.physical-edit.desktop",
      "web-sqlite": "capabilities.sqlite.physical-edit.web",
      "desktop-postgres": "capabilities.physicalEdit.desktopPostgres.scope",
      "desktop-mysql": "capabilities.physicalEdit.desktopMysql.scope",
      "web-postgres": "capabilities.physicalEdit.webPostgres.scope",
      "web-mysql": "capabilities.physicalEdit.webPostgres.scope"
    }
  }
} as const satisfies Record<CapabilityId, { name: MessageKey; category: MessageKey; targets: Record<CapabilityTarget, MessageKey> }>;

export const capabilityTargetMessages = {
  "desktop-sqlite": "capabilities.target.desktopSqlite",
  "web-sqlite": "capabilities.target.webSqlite",
  "desktop-postgres": "capabilities.target.desktopPostgres",
  "desktop-mysql": "capabilities.target.desktopMysql",
  "web-postgres": "capabilities.target.webPostgres",
  "web-mysql": "capabilities.target.webMysql"
} as const;
export const capabilityStatusMessages = {
  "supported": "capabilities.status.supported",
  "partial": "capabilities.status.partial",
  "unavailable": "capabilities.status.unavailable"
} as const satisfies Record<CapabilityStatus, MessageKey>;
