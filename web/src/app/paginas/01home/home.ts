import { Component, ElementRef, ViewChild, HostListener, signal, afterNextRender, DestroyRef, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { enlaces } from '../../configuracion/enlaces';

interface Captura {
    src: string;
    alt: string;
    titulo: string;
}

interface Diapositiva {
    texto: string;
    imagenMobile: string;
    imagenTablet: string;
    imagenDesktop: string;
    alt: string;
}

@Component({
    selector: 'app-home',
    imports: [RouterLink],
    templateUrl: './home.html',
    styleUrl: './home.scss'
})

export class Home {

    // Acceso a la aplicación de gestión
    readonly enlaces = enlaces;

    // SLIDER PRINCIPAL DE LA WEB COMERCIAL
    readonly diapositivas: Diapositiva[] = [
        {
            texto: '¿Te gustaría dejar un mensaje personalizado que se envíe de forma póstuma?',
            imagenMobile: '/imagenes/slider_home/slider_carta_manuscrita_despedida_personal_mob.avif',
            imagenTablet: '/imagenes/slider_home/slider_carta_manuscrita_despedida_personal_desk.avif',
            imagenDesktop: '/imagenes/slider_home/slider_carta_manuscrita_despedida_personal.avif',
            alt: 'Carta manuscrita de despedida personal vintage'
        },
        {
            texto: 'Si quieres dejar una despedida preparada para cuando ya no estés, aprovecha esta oportunidad.',
            imagenMobile: '/imagenes/slider_home/slider_sobre_despedida_personal_en_mano_mob.avif',
            imagenTablet: '/imagenes/slider_home/slider_sobre_despedida_personal_en_mano_desk.avif',
            imagenDesktop: '/imagenes/slider_home/slider_sobre_despedida_personal_en_mano.avif',
            alt: 'Sobre entregado entre manos de forma personal vintage'
        },
        {
            texto: 'Aquí podrás dejar constancia de tu despedida y que otras personas lo envíen por ti.',
            imagenMobile: '/imagenes/slider_home/slider_barca_navegando_hacia_el_ocaso_mob.avif',
            imagenTablet: '/imagenes/slider_home/slider_barca_navegando_hacia_el_ocaso_desk.avif',
            imagenDesktop: '/imagenes/slider_home/slider_barca_navegando_hacia_el_ocaso.avif',
            alt: 'Barca solitaria navegando en el mar hacia el ocaso'
        }
    ];

    readonly sliderActual = signal(0);
    readonly sliderAnterior = signal<number | null>(null);
    readonly sliderPausado = signal(false);
    readonly duracionDiapositiva = 7000;
    readonly duracionTransicion = 900;

    private sliderIntervalo?: ReturnType<typeof setInterval>;
    private sliderFinTransicion?: ReturnType<typeof setTimeout>;
    private sliderConPuntero = false;
    private sliderConFoco = false;

    // Inicialización del slider y limpieza de los temporizadores al abandonar la página
    constructor() {
        afterNextRender(() => {
            this.sliderPausado.set(window.matchMedia('(prefers-reduced-motion: reduce)').matches);
            this.sliderIntervalo = setInterval(() => {
                if (this.sliderPausado() || this.sliderConPuntero || this.sliderConFoco) return;
                this.avanzarSlider();
            }, this.duracionDiapositiva);
        });

        inject(DestroyRef).onDestroy(() => {
            clearInterval(this.sliderIntervalo);
            clearTimeout(this.sliderFinTransicion);
        });
    }

    // Avance automático hacia la siguiente diapositiva
    private avanzarSlider(): void {
        const siguiente = (this.sliderActual() + 1) % this.diapositivas.length;
        this.cambiarDiapositiva(siguiente);
    }

    // Selección manual de una diapositiva desde los bullets
    seleccionarDiapositiva(indice: number): void {
        this.sliderPausado.set(true);
        this.cambiarDiapositiva(indice);
    }

    // Cambio de diapositiva con transición simultánea de entrada y salida
    private cambiarDiapositiva(indice: number): void {
        if (indice < 0 || indice >= this.diapositivas.length) return;
        if (indice === this.sliderActual() || this.sliderAnterior() !== null) return;

        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            this.sliderActual.set(indice);
            return;
        }

        this.sliderAnterior.set(this.sliderActual());
        this.sliderActual.set(indice);

        this.sliderFinTransicion = setTimeout(() => {
            this.sliderAnterior.set(null);
        }, this.duracionTransicion);
    }

    // Control manual de la reproducción automática
    alternarReproduccionSlider(): void {
        this.sliderPausado.update(pausado => !pausado);
    }

    // Pausa temporal mientras el usuario mantiene el puntero sobre el slider
    controlarPunteroSlider(dentro: boolean): void {
        this.sliderConPuntero = dentro;
    }

    // Pausa temporal durante la navegación mediante teclado
    controlarFocoSlider(): void {
        this.sliderConFoco = true;
    }

    // Reanudación al abandonar el slider si no existe una pausa manual
    salirFocoSlider(evento: FocusEvent): void {
        const contenedor = evento.currentTarget as HTMLElement;
        this.sliderConFoco = contenedor.contains(evento.relatedTarget as Node | null);
    }

    // VISOR DE CAPTURAS A PANTALLA COMPLETA
    @ViewChild('dialogoCapturas')
    private dialogoCapturas?: ElementRef<HTMLDialogElement>;

    @ViewChild('zonaImagenVisor')
    private zonaImagenVisor?: ElementRef<HTMLElement>;

    @ViewChild('imagenVisor')
    private imagenVisor?: ElementRef<HTMLImageElement>;

    // Control del tamaño de la imagen ampliada
    readonly anchoZoomVisor = signal<number | null>(null);
    readonly factorZoomVisor = 1.25;
    readonly limiteZoomVisor = 3;


    tipoGaleria: 'desktop' | 'mobile' = 'desktop';
    indiceCaptura = 0;

    get capturasVisor(): Captura[] {
        return this.tipoGaleria === 'desktop'
            ? this.capturasDesktop
            : this.capturasMobile;
    }

    get capturaActual(): Captura | undefined {
        return this.capturasVisor[this.indiceCaptura];
    }

    abrirVisor(
        tipo: 'desktop' | 'mobile',
        indice: number
    ): void {
        this.tipoGaleria = tipo;
        this.indiceCaptura = indice;
        this.ajustarImagenVisor();
        this.dialogoCapturas?.nativeElement.showModal();
    }

    cerrarVisor(): void {
        this.dialogoCapturas?.nativeElement.close();
    }


    // Ampliación y reducción progresiva de la imagen
    cambiarZoomVisor(direccion: -1 | 1): void {
        const imagen = this.imagenVisor?.nativeElement;
        const zona = this.zonaImagenVisor?.nativeElement;

        if (!imagen || !zona || !imagen.complete || !imagen.naturalWidth || !imagen.naturalHeight) return;

        const anchoActual = imagen.getBoundingClientRect().width;
        const escalaAjustada = Math.min(1, zona.clientWidth / imagen.naturalWidth, zona.clientHeight / imagen.naturalHeight);
        const anchoAjustado = imagen.naturalWidth * escalaAjustada;
        const anchoMaximo = imagen.naturalWidth * this.limiteZoomVisor;

        if (direccion === -1 && anchoActual <= anchoAjustado + 1) return;

        const nuevoAncho = direccion === 1
            ? Math.min(anchoActual * this.factorZoomVisor, anchoMaximo)
            : anchoActual / this.factorZoomVisor;

        if (direccion === -1 && nuevoAncho <= anchoAjustado + 1) {
            this.ajustarImagenVisor();
            return;
        }

        this.anchoZoomVisor.set(nuevoAncho);
    }

    // Visualización de la imagen en su tamaño original
    mostrarTamanoOriginal(): void {
        const imagen = this.imagenVisor?.nativeElement;

        if (!imagen || !imagen.complete || !imagen.naturalWidth) return;

        this.anchoZoomVisor.set(imagen.naturalWidth);
    }

    // Ajuste de la imagen al espacio disponible y restablecimiento del desplazamiento
    ajustarImagenVisor(): void {
        this.anchoZoomVisor.set(null);
        this.zonaImagenVisor?.nativeElement.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    }


    cambiarCaptura(direccion: -1 | 1): void {
        const total = this.capturasVisor.length;

        if (total === 0) return;

        this.ajustarImagenVisor();
        this.indiceCaptura = (this.indiceCaptura + direccion + total) % total;
    }

    @HostListener('window:keydown', ['$event'])
    controlarTeclado(evento: KeyboardEvent): void {
        if (!this.dialogoCapturas?.nativeElement.open) return;

        if (this.anchoZoomVisor() !== null &&
        this.zonaImagenVisor?.nativeElement.contains(evento.target as Node)) return;

        if (evento.key === 'ArrowLeft') {
            evento.preventDefault();
            this.cambiarCaptura(-1);
        }

        if (evento.key === 'ArrowRight') {
            evento.preventDefault();
            this.cambiarCaptura(1);
        }
    }



    readonly capturasDesktop: Captura[] = [
        {
            src: '/imagenes/panel_desktop/01bo_crear_cuenta_desktop.webp',
            titulo: 'Crear una cuenta',
            alt: 'Formulario de registro de Mi Despedida en escritorio'
        },
        {
            src: '/imagenes/panel_desktop/02bo_acceso_cuenta_desktop.webp',
            titulo: 'Iniciar sesión',
            alt: 'Pantalla de acceso a Mi Despedida en escritorio'
        },
        {
            src: '/imagenes/panel_desktop/03bo_recuperar_contrasena_desktop.webp',
            titulo: 'Recuperar contraseña',
            alt: 'Formulario para recuperar la contraseña en escritorio'
        },
        {
            src: '/imagenes/panel_desktop/04bo_acceso_lanzador_desktop.webp',
            titulo: 'Acceso como lanzador',
            alt: 'Pantalla de acceso de lanzadores en escritorio'
        },
        {
            src: '/imagenes/panel_desktop/05bo_dashboard_desktop.webp',
            titulo: 'Tu espacio personal',
            alt: 'Dashboard de Mi Despedida en escritorio'
        },
        {
            src: '/imagenes/panel_desktop/06bo_perfil_desktop.webp',
            titulo: 'Gestión del perfil',
            alt: 'Pantalla del perfil de administrador en escritorio'
        },
        {
            src: '/imagenes/panel_desktop/07bo_lanzadores_desktop.webp',
            titulo: 'Contactos lanzadores',
            alt: 'Gestión de contactos lanzadores en escritorio'
        },
        {
            src: '/imagenes/panel_desktop/08bo_destinatarios_desktop.webp',
            titulo: 'Contactos destinatarios',
            alt: 'Gestión de contactos destinatarios en escritorio'
        },
        {
            src: '/imagenes/panel_desktop/09bo_destinatario_edicion_desktop.webp',
            titulo: 'Edición de destinatarios',
            alt: 'Formulario de edición de un contacto destinatario en escritorio'
        }
    ];


    readonly capturasMobile: Captura[] = [
        {
            src: '/imagenes/panel_mobile/01bo_crear_cuenta_mobile.webp',
            titulo: 'Crear una cuenta',
            alt: 'Formulario de registro de Mi Despedida en móvil'
        },
        {
            src: '/imagenes/panel_mobile/02bo_acceso_cuenta_mobile.webp',
            titulo: 'Iniciar sesión',
            alt: 'Pantalla de acceso a Mi Despedida en móvil'
        },
        {
            src: '/imagenes/panel_mobile/03bo_recuperar_contrasena_mobile.webp',
            titulo: 'Recuperar contraseña',
            alt: 'Formulario para recuperar la contraseña en móvil'
        },
        {
            src: '/imagenes/panel_mobile/04bo_acceso_lanzador_mobile.webp',
            titulo: 'Acceso como lanzador',
            alt: 'Pantalla de acceso de lanzadores en móvil'
        },
        {
            src: '/imagenes/panel_mobile/05bo_dashboard_mobile.webp',
            titulo: 'Tu espacio desde el móvil',
            alt: 'Dashboard de Mi Despedida en móvil'
        },
        {
            src: '/imagenes/panel_mobile/06bo_perfil_mobile.webp',
            titulo: 'Tu perfil',
            alt: 'Vista móvil del perfil del administrador'
        },
        {
            src: '/imagenes/panel_mobile/07bo_lanzadores_mobile.webp',
            titulo: 'Tus lanzadores',
            alt: 'Vista móvil de los contactos lanzadores'
        },
        {
            src: '/imagenes/panel_mobile/08bo_destinatarios_mobile.webp',
            titulo: 'Tus destinatarios',
            alt: 'Vista móvil de los contactos destinatarios'
        },
        {
            src: '/imagenes/panel_mobile/09bo_destinatario_edicion_mobile.webp',
            titulo: 'Edición de destinatarios',
            alt: 'Vista móvil del formulario de edición de destinatarios'
        }


    ];


    // Obtención de la ruta de la miniatura optimizada para los carruseles
    rutaMiniatura(captura: Captura): string {
        return captura.src.replace(/\/([^/]+)$/, '/miniaturas/$1');
    }

    @ViewChild('carruselDesktop')
    private carruselDesktop?: ElementRef<HTMLElement>;

    @ViewChild('carruselMobile')
    private carruselMobile?: ElementRef<HTMLElement>;

    moverDesktop(direccion: -1 | 1): void {
        this.desplazar(
            this.carruselDesktop?.nativeElement,
            direccion
        );
    }

    moverMobile(direccion: -1 | 1): void {
        this.desplazar(
            this.carruselMobile?.nativeElement,
            direccion
        );
    }

    private desplazar(
        carrusel: HTMLElement | undefined,
        direccion: -1 | 1
    ): void {
        if (!carrusel) return;

        const tarjeta = carrusel.querySelector<HTMLElement>(
            '.home__captura'
        );

        const anchoTarjeta =
            tarjeta?.getBoundingClientRect().width ??
            carrusel.clientWidth;

        const estilos = getComputedStyle(carrusel);
        const separacion = parseFloat(estilos.columnGap) || 0;

        carrusel.scrollBy({
            left: (anchoTarjeta + separacion) * direccion,
            behavior: window.matchMedia(
                '(prefers-reduced-motion: reduce)'
            ).matches ? 'instant' : 'smooth'
        });
    }
}
