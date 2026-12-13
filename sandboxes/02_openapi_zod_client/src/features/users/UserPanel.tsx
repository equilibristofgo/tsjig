import { listUsers, User } from "../../api/usersClient";

/** UserPanelProps supplies preloaded or refreshed User rows. */
export interface UserPanelProps {
  users: User[];
}

/** loadUserPanel delegates exclusively to the typed OpenAPI client in src/api/. */
export function loadUserPanel(): Promise<User[]> {
  return listUsers();
}

/** UserPanel renders a table of Zod-validated User records. */
export function UserPanel({ users }: UserPanelProps) {
  return (
    <section>
      <h2>Users ({users.length})</h2>
      <ul>
        {users.map((u) => (
          <li key={u.id}>
            {u.email} ({u.priority})
          </li>
        ))}
      </ul>
    </section>
  );
}
