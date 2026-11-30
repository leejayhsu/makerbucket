import { Button } from "@fluxui-dev/react";
import { ArrowUpTrayIcon, XMarkIcon } from "@fluxui-dev/react/icons";
import { useId, useRef, useState } from "react";

const modelExtensions = new Set([".stl", ".3mf", ".step", ".stp", ".sc"]);
const acceptedExtensions = [
  ...modelExtensions,
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".txt",
  ".md",
].join(",");
const supportedExtensions = new Set(acceptedExtensions.split(","));

export type QueuedFile = { id: number; file: File; folder?: { root: string; path: string } };

export function selectedFolderName(files: QueuedFile[]) {
  return files.find((entry) => entry.folder)?.folder?.root;
}

export function uploadBody(form: HTMLFormElement, files: QueuedFile[]) {
  const body = new FormData(form);
  const title = body.get("title");
  const root = selectedFolderName(files);
  if (root && typeof title === "string" && !title.trim()) {
    body.set("title", Array.from(root.trim()).slice(0, 160).join(""));
  }
  for (const { file, folder } of files) {
    if (folder) body.append("relative_path", folder.path);
    // Directory picks can send the whole path as the multipart filename by default.
    body.append("files", file, file.name);
  }
  return body;
}

export function UploadFilePicker({
  allowFolder = false,
  disabled,
  files,
  maxFiles,
  help,
  onChange,
  onError,
}: {
  allowFolder?: boolean;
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
  const folderInput = useRef<HTMLInputElement>(null);
  const nextId = useRef(0);
  const [dragging, setDragging] = useState(false);
  const [skippedFiles, setSkippedFiles] = useState(0);
  const canBrowseFolder = allowFolder && "webkitdirectory" in HTMLInputElement.prototype;
  const selectedFolder = selectedFolderName(files);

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

  function chooseFolder(incoming: FileList) {
    if (disabled || !incoming.length) return;
    const entries: QueuedFile[] = [];
    let hasPart = false;
    for (const file of incoming) {
      const extension = file.name.match(/\.[^.]+$/)?.[0].toLowerCase() ?? "";
      if (!supportedExtensions.has(extension)) continue;
      const relativePath = file.webkitRelativePath;
      const separator = relativePath.indexOf("/");
      if (separator < 1 || separator === relativePath.length - 1) {
        onError("Could not read the selected folder. Try browsing for individual files.");
        return;
      }
      if (entries.length === maxFiles) {
        onError(
          `The folder contains more than ${maxFiles} supported files. Choose a smaller folder.`,
        );
        return;
      }
      hasPart ||= modelExtensions.has(extension);
      entries.push({
        id: nextId.current++,
        file,
        folder: { root: relativePath.slice(0, separator), path: relativePath.slice(separator + 1) },
      });
    }
    if (!hasPart) {
      onError("Choose a folder with at least one STL, 3MF, STEP, STP, or SolidCraft (.sc) file.");
      return;
    }
    setSkippedFiles(incoming.length - entries.length);
    onChange(entries);
  }

  return (
    <>
      <label htmlFor={inputId}>3D files and attachments</label>
      <input
        ref={input}
        id={inputId}
        type="file"
        accept={acceptedExtensions}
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
      {canBrowseFolder && (
        <input
          ref={folderInput}
          type="file"
          webkitdirectory=""
          hidden
          disabled={disabled}
          onChange={(event) => {
            const field = event.currentTarget;
            if (field.files) chooseFolder(field.files);
            field.value = "";
          }}
        />
      )}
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
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          if (disabled) return;
          if (
            Array.from(event.dataTransfer.items).some(
              (item) => item.kind === "file" && item.webkitGetAsEntry?.()?.isDirectory,
            )
          ) {
            onError(
              canBrowseFolder
                ? "Use Browse folder to add a folder, or drop the individual files here."
                : "Open the folder and drop the individual files here.",
            );
            return;
          }
          addFiles(event.dataTransfer.files);
        }}
      >
        <p>Drag and drop files here</p>
        <div className="flex flex-wrap justify-center gap-2">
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
          {canBrowseFolder && (
            <Button
              type="button"
              size="sm"
              aria-describedby={helpId}
              disabled={disabled}
              onClick={() => folderInput.current?.click()}
            >
              Browse folder
            </Button>
          )}
        </div>
      </div>
      <p className="field-help" id={helpId}>
        {help} 128 MiB per file, 256 MiB per upload.
        {canBrowseFolder &&
          " Choosing a folder replaces the selection and includes its subfolders."}
      </p>
      {selectedFolder && (
        <p className="field-help wrap-anywhere" role="status">
          Folder: {selectedFolder}
          {skippedFiles > 0 &&
            ` · ${skippedFiles} unsupported ${skippedFiles === 1 ? "file" : "files"} skipped`}
        </p>
      )}
      <p className="sr-only" role="status">
        {files.length ? `${files.length} selected ${files.length === 1 ? "file" : "files"}.` : ""}
      </p>
      {files.length > 0 && (
        <ul className="queued-files" aria-label="Selected files">
          {files.map(({ id, file, folder }) => {
            const label = folder?.path ?? file.name;
            return (
              <li key={id}>
                <span>{label}</span>
                <Button
                  type="button"
                  variant="subtle"
                  size="sm"
                  icon={XMarkIcon}
                  aria-label={`Remove ${label} from selection`}
                  disabled={disabled}
                  onClick={() => onChange(files.filter((entry) => entry.id !== id))}
                />
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
