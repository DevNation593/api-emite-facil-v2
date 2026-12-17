/**
 * Una tarea periódica que puede cortarse a mitad y seguir en la siguiente pasada. El tick la llama con un plazo y el
 * cursor que dejó la pasada anterior; el cursor se guarda entre pasadas.
 */
export interface PeriodicTask {
  name: string;
  intervalMs: number;
  /** Trabaja hasta terminar o hasta `deadline` (epoch ms). Devuelve null si terminó, o el cursor para seguir. */
  run(deadline: number, cursor: string | null): Promise<string | null>;
}
