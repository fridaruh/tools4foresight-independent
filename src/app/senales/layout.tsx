import { SenalesSidebar } from "@/components/SenalesSidebar";

// Toda la sección de señales (lista, detalle, favoritos) comparte la barra lateral
// izquierda. Cada página hace su propio guard (`requireUserPage`): un layout no se
// vuelve a renderizar en cada navegación, así que no es lugar para autorizar.
export default function SenalesLayout({ children }: { children: React.ReactNode }) {
  return (
    <div
      data-section="senales"
      className="mx-auto flex w-full max-w-7xl flex-1 gap-8 px-6 py-8 max-md:flex-col max-md:gap-5 sm:px-10"
    >
      <SenalesSidebar />
      <main className="min-w-0 flex-1">{children}</main>
    </div>
  );
}
