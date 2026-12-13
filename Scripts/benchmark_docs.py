"""Create isolated 100k Markdown fixtures and run the opt-in native benchmark."""
import os
from pathlib import Path
import subprocess
import tempfile


def populate(root, flat, long=False):
    for group in range(100):
        folder = root if flat else root / f"组-{group:03}"
        folder.mkdir(exist_ok=True)
        for index in range(group * 1000, (group + 1) * 1000):
            note = folder / f"资料-{index:05}.md"
            details = ""
            if long:
                details = "".join(
                    f"\n## 场景 {step}\n账户 {index * 417 + step} 请求退款，"
                    f"金额 {index * step % 7919} 元。校验支付渠道、到账日期和订单状态。"
                    f" Reference {(index * 104729 + step * 524287):010x}\n"
                    for step in range(1, 17)
                )
            note.write_text(
                f"# 工作记录 {index}\n\nNotes for order {index}\n\n参考 资料-{index:05} 退款政策与到账方式\n" + details,
                encoding="utf-8",
            )


if __name__ == "__main__":
    for single_folder, long in [(False, False), (True, False), (False, True)]:
        with tempfile.TemporaryDirectory(prefix="nodal-docs-") as folder_name:
            print("Flat" if single_folder else "100 folders", "long" if long else "short", flush=True)
            populate(Path(folder_name), single_folder, long)
            subprocess.run(
                ["cargo", "test", "-p", "nodalstudio-desktop", "--lib",
                 "docs::search::tests::measure_docs", "--", "--ignored", "--nocapture"],
                cwd=Path(__file__).resolve().parents[1],
                env={**os.environ, "DOCS_BENCH_ROOT": folder_name},
                check=True,
            )
