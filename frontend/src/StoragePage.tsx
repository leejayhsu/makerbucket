import { Table } from "@fluxui-dev/react";
import { useEffect, useState } from "react";

type FileUsage = { file_count: number; logical_bytes: number };
type StorageUsage = {
  total: FileUsage;
  geometry: FileUsage;
  attachments: FileUsage;
};

const rows = [
  ["geometry", "Geometry"],
  ["attachments", "Attachments"],
  ["total", "Total originals"],
] as const;

export function StoragePage() {
  const [usage, setUsage] = useState<StorageUsage>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/storage", { signal: controller.signal, cache: "no-store" })
      .then((response): Promise<StorageUsage> => {
        if (!response.ok) throw new Error("Could not load storage usage.");
        return response.json();
      })
      .then((value) => {
        if (!controller.signal.aborted) setUsage(value);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, []);

  return (
    <>
      <div className="page-heading">
        <h1 id="storage-heading">Storage</h1>
        <p>
          Sizes come from original files tracked in the library. They do not measure physical disk
          usage or free space.
        </p>
      </div>
      <div className="panel">
        {usage ? (
          <Table aria-labelledby="storage-heading">
            <Table.Columns>
              <Table.Column scope="col">File type</Table.Column>
              <Table.Column scope="col" align="end">
                Files
              </Table.Column>
              <Table.Column scope="col" align="end">
                Logical bytes
              </Table.Column>
            </Table.Columns>
            <Table.Rows>
              {rows.map(([kind, label]) => (
                <Table.Row key={kind}>
                  <th scope="row" className="text-start text-sm font-medium">
                    {label}
                  </th>
                  <Table.Cell align="end" className="tabular-nums">
                    {usage[kind].file_count.toLocaleString()}
                  </Table.Cell>
                  <Table.Cell align="end" className="tabular-nums">
                    {usage[kind].logical_bytes.toLocaleString()}
                  </Table.Cell>
                </Table.Row>
              ))}
            </Table.Rows>
          </Table>
        ) : failed ? (
          <p className="error" role="alert">
            Could not load storage usage.
          </p>
        ) : (
          <p role="status">Loading storage usage…</p>
        )}
      </div>
    </>
  );
}
