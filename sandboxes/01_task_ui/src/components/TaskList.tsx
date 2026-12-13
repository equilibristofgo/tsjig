import { Task } from "../types/task";

/** TaskListProps configures rendering and toggle callbacks for TaskList. */
export interface TaskListProps {
  tasks: Task[];
  onToggle: (id: string) => void;
}

/** TaskList renders an accessible list of Task rows with completion toggles. */
export function TaskList({ tasks, onToggle }: TaskListProps) {
  return (
    <ul>
      {tasks.map((t) => (
        <li key={t.id}>
          <button type="button" onClick={() => onToggle(t.id)}>
            {t.completed ? "[x]" : "[ ]"} {t.title}
          </button>
        </li>
      ))}
    </ul>
  );
}
