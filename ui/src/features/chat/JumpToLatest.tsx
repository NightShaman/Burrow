export function JumpToLatest({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      className="chat-jump-latest"
      aria-label="Jump to latest message"
      title="Jump to latest message"
      onClick={onClick}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M12 4v16m-6-6 6 6 6-6" />
      </svg>
    </button>
  );
}
