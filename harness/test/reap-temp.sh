#!/bin/bash
# Borra los temporales de una corrida de pruebas cuando termina el proceso que los creó (bun test no emite
# "exit" ni "beforeExit", así que lo hace este proceso aparte, lanzado por test/helpers.ts). Normalmente ya los borró
# el afterAll global de test/setup.ts y la lista no existe; esto queda para una corrida cortada (Ctrl+C, tiempo límite).
# Uso: reap-temp.sh PID LISTA RAIZ. LISTA tiene una carpeta por línea; solo se borran RAIZ/chimp-*.
pid=$1
list=$2
root=$3
while kill -0 "$pid" 2>/dev/null; do sleep 0.5; done
[ -f "$list" ] || exit 0
while IFS= read -r d; do
  case "$d" in
    "$root"/chimp-*)
      # rm no sigue enlaces; si una prueba dejó carpetas sin permiso de escritura, se devuelve y se reintenta
      rm -rf -- "$d" 2>/dev/null || { chmod -R u+rwx -- "$d" 2>/dev/null; rm -rf -- "$d" 2>/dev/null; }
      ;;
  esac
done < "$list"
rm -f -- "$list"
