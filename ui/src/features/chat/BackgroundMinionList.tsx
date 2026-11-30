import type { BackgroundMinion } from './chatActivityProjection';

export function BackgroundMinionList({
  minions,
  onOpenMinion,
}: {
  minions: BackgroundMinion[];
  onOpenMinion?: (child: BackgroundMinion) => void;
}) {
  return (
    <ul className="background-minions" aria-label="Follow-up Minions">
      {minions.map((child) => (
        <li className="background-minion" key={child.id}>
          <span className={`background-minion-dot ${child.tone}`} aria-hidden="true" />
          <div>
            <div className="background-minion-heading">
              {child.sessionId && onOpenMinion ? (
                <button className="secondary" type="button" onClick={() => onOpenMinion(child)}>
                  {child.label}
                </button>
              ) : (
                <strong>{child.label}</strong>
              )}
              <span>{child.status}</span>
            </div>
            {(child.currentWork || child.result) && <p>{child.currentWork ?? child.result}</p>}
          </div>
        </li>
      ))}
    </ul>
  );
}
