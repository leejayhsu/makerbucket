import { Button } from "@fluxui-dev/react";
import { ArrowUpTrayIcon, XMarkIcon } from "@fluxui-dev/react/icons";
import { useId, useRef, useState } from "react";

export type QueuedFile = { id: number; file: File };

export function uploadBody(form: HTMLFormElement, files: QueuedFile[]) {
  const body = new FormData(form);
  for (const { file } of files) body.append("files", file);
  return body;
}

export function UploadFilePicker({
  disabled,
  files,
  maxFiles,
  help,
  onChange,
  onError,
}: {
  disabled: boolean;
  files: QueuedFile[];
  maxFiles: number;
  help: string;
  onChange: (files: QueuedFile[]) => void;
  onError: (message: string) => void;
}) {
  const inputId = useId();
  const helpId = `${inputId}-help`;
  const input = useRef<HTMLInputElement>(null);
  const nextId = useRef(0);
  const [dragging, setDragging] = useState(false);

  function addFiles(incoming: FileList) {
    if (disabled || !incoming.length) return;
    if (files.length + incoming.length > maxFiles) {
      onError(
        `No files added to the selection. Choose at most ${maxFiles} ${maxFiles === 1 ? "file" : "files"} per upload.`,
      );
      return;
    }
    onChange([...files, ...Array.from(incoming, (file) => ({ id: nextId.current++, file }))]);
  }

  return (
    <>
      <label htmlFor={inputId}>3D files and attachments</label>
      <input
        ref={input}
        id={inputId}
        type="file"
        accept=".stl,.3mf,.step,.stp,.png,.jpg,.jpeg,.webp,.gif,.txt,.md"
        aria-describedby={helpId}
        multiple
        hidden
        disabled={disabled}
        onChange={(event) => {
          const field = event.currentTarget;
          if (field.files) addFiles(field.files);
          field.value = "";
        }}
      />
      <div
        className="file-dropzone"
        data-dragging={dragging && !disabled ? "" : undefined}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = disabled ? "none" : "copy";
          if (!disabled) setDragging(true);
        }}
        onDragLeave={(event) => {
          if (
            !(event.relatedTarget instanceof Node) ||
            !event.currentTarget.contains(event.relatedTarget)
          ) {
            setDragging(false);
          }
        }}
        onDrop={(event) => {
          setDragging(false);
          if (!event.dataTransfer.files.length) return;
          event.preventDefault();
          addFiles(event.dataTransfer.files);
        }}
      >
        <p>Drag and drop files here</p>
        <Button
          type="button"
          size="sm"
          icon={ArrowUpTrayIcon}
          aria-describedby={helpId}
          disabled={disabled}
          onClick={() => input.current?.click()}
        >
          Browse files
        </Button>
      </div>
      <p className="field-help" id={helpId}>
        {help} 128 MiB per file, 256 MiB per upload.
      </p>
      <p className="sr-only" role="status">
        {files.length ? `${files.length} selected ${files.length === 1 ? "file" : "files"}.` : ""}
      </p>
      {files.length > 0 && (
        <ul className="queued-files" aria-label="Selected files">
          {files.map(({ id, file }) => (
            <li key={id}>
              <span>{file.name}</span>
              <Button
                type="button"
                variant="subtle"
                size="sm"
                icon={XMarkIcon}
                aria-label={`Remove ${file.name} from selection`}
                disabled={disabled}
                onClick={() => onChange(files.filter((entry) => entry.id !== id))}
              />
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
