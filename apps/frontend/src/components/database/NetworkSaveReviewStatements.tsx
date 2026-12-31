import { useState } from "react";
import { useI18n } from "../../i18n";
import type { NetworkKeyPredicate, NetworkRowData } from "../../platform/types";
import { resultCellText } from "../query/result-profile";
import type { NetworkSaveReview } from "./table-edit-session";

type Readback = { index: number } & (
  | { state: "reading" | "unavailable" }
  | { state: "loaded"; row: NetworkRowData }
);

export function NetworkSaveReviewStatements({ review, readRow, disabled }: {
  review: NetworkSaveReview;
  readRow: (key: NetworkKeyPredicate[]) => Promise<NetworkRowData>;
  disabled: boolean;
}) {
  const { t } = useI18n();
  const [readback, setReadback] = useState<Readback>();

  // A batch can contain 100 large rows. Only read the row the user asked to compare.
  async function inspect(index: number, key: NetworkKeyPredicate[]) {
    setReadback({ index, state: "reading" });
    try {
      const row = await readRow(key);
      setReadback({ index, state: "loaded", row });
    } catch {
      // A missing row does not prove that this particular transaction deleted it.
      setReadback({ index, state: "unavailable" });
    }
  }

  return <details>
    <summary>{t("networkReview.statements", { count: review.statements.length })}</summary>
    <ol>
      {review.statements.map((statement, index) => {
        const key = review.keys[index];
        const current = readback?.index === index ? readback : undefined;
        return <li key={index}>
          <pre tabIndex={0}><code>{statement}</code></pre>
          {key ? <button type="button" disabled={disabled || readback?.state === "reading"}
            onClick={() => void inspect(index, key)}>
            {current?.state === "reading" ? t("tableData.loading") : t("networkReview.lookup")}
          </button> : <span>{t("networkReview.noKey")}</span>}
          {current?.state === "unavailable" && <p role="status">{t("networkReview.unavailable")}</p>}
          {current?.state === "loaded" && <div role="status">
            <strong>{t("networkReview.currentRow")}</strong>
            <dl>{current.row.columns.map(({ name }, column) => {
              const cell = current.row.cells[column];
              return <div key={name}><dt>{name}</dt><dd>{cell ? resultCellText(cell) : "—"}</dd></div>;
            })}</dl>
          </div>}
        </li>;
      })}
    </ol>
  </details>;
}
