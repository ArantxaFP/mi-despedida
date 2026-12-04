import { Component } from '@angular/core';

// Estructura de cada pregunta frecuente
interface PreguntaFrecuente {
    pregunta: string;
    respuesta: string;
}

// Agrupación temática de las preguntas frecuentes
interface GrupoPreguntas {
    titulo: string;
    preguntas: PreguntaFrecuente[];
}

@Component({
    selector: 'app-faqs',
    templateUrl: './faqs.html',
    styleUrl: './faqs.scss'
})

export class Faqs {

    // Contenido de las preguntas frecuentes organizado por temática
    readonly grupos: GrupoPreguntas[] = [
        {
            titulo: 'Sobre Mi Despedida',
            preguntas: [
                {
                    pregunta: '¿Qué es Mi Despedida?',
                    respuesta: 'Mi Despedida es una aplicación diseñada para que puedas preparar anticipadamente la comunicación de tu fallecimiento y dejar mensajes personales de despedida a las personas que tú decidas. Su finalidad es facilitar esta comunicación a tus personas de confianza y permitir que tus destinatarios reciban las palabras que hayas querido dejarles.'
                },
                {
                    pregunta: '¿Por qué se ha creado Mi Despedida?',
                    respuesta: 'Cuando una persona fallece, sus familiares y allegados no siempre conocen a todas las personas que han formado parte de su vida. Mi Despedida pretende facilitar que estas personas puedan conocer su fallecimiento y, cuando corresponda, recibir información sobre la ceremonia de despedida y un mensaje personal.'
                },
                {
                    pregunta: '¿Puedo utilizar actualmente Mi Despedida para preparar mi despedida real?',
                    respuesta: 'No. Actualmente Mi Despedida es un prototipo académico desarrollado como Trabajo Final de Máster de la Universitat Oberta de Catalunya (UOC). Solo debe utilizarse para realizar pruebas con datos ficticios y direcciones de correo autorizadas. No garantiza la conservación ni la entrega futura de mensajes reales.'
                },
                {
                    pregunta: '¿Tiene algún coste utilizar Mi Despedida?',
                    respuesta: 'Durante esta fase académica no existen suscripciones, contrataciones comerciales ni pagos asociados al uso de la aplicación.'
                }
            ]
        },
        {
            titulo: 'Mi cuenta',
            preguntas: [
                {
                    pregunta: '¿Cómo puedo crear mi cuenta?',
                    respuesta: 'Debes acceder al formulario de registro, introducir un nombre, una dirección de correo electrónico de prueba y una contraseña, y leer la política de privacidad. Una vez completado el registro, recibirás un correo electrónico para verificar tu dirección.'
                },
                {
                    pregunta: '¿Qué significa ser administrador de una cuenta?',
                    respuesta: 'El administrador es el titular de la cuenta que prepara su propia despedida. Desde su espacio privado puede gestionar sus datos, sus contactos destinatarios, sus mensajes personales y las personas autorizadas para activar su despedida.'
                },
                {
                    pregunta: '¿Qué hago si no recibo el correo de verificación?',
                    respuesta: 'Comprueba que has introducido correctamente la dirección de correo electrónico y revisa las carpetas de correo no deseado o spam. La recepción de los correos también puede verse afectada por las limitaciones de los proveedores utilizados durante esta fase académica.'
                },
                {
                    pregunta: '¿Qué ocurre si olvido mi contraseña?',
                    respuesta: 'Puedes solicitar la recuperación de tu contraseña desde la pantalla de acceso a la aplicación. Recibirás un correo electrónico con las instrucciones necesarias para establecer una nueva contraseña.'
                },
                {
                    pregunta: '¿Puedo dar de baja mi cuenta?',
                    respuesta: 'Sí, siempre que no exista un proceso de activación que impida realizar esta operación. La baja supone la eliminación definitiva de los contactos destinatarios, los mensajes personales y los datos personales asociados que deban eliminarse según las reglas de conservación de la aplicación.'
                },
                {
                    pregunta: '¿Puedo recuperar mis mensajes después de dar de baja mi cuenta?',
                    respuesta: 'No. Aunque se permita reactivar una cuenta dada de baja, los contactos y mensajes eliminados durante la baja no podrán recuperarse. Deberás volver a preparar tu despedida.'
                }
            ]
        },
        {
            titulo: 'Contactos destinatarios y mensajes personales',
            preguntas: [
                {
                    pregunta: '¿Quiénes son los contactos destinatarios?',
                    respuesta: 'Son las personas que tú designas para recibir la comunicación de tu despedida. Pueden ser familiares, amistades, compañeros de trabajo o cualquier otra persona a la que quieras hacer llegar esta información.'
                },
                {
                    pregunta: '¿Tengo que escribir un mensaje personal para todos mis contactos?',
                    respuesta: 'No. Puedes añadir contactos destinatarios sin necesidad de escribir un mensaje individual para cada uno. Los contactos que no tengan un mensaje personal asociado recibirán únicamente la comunicación general de despedida.'
                },
                {
                    pregunta: '¿Puedo escribir un mensaje diferente para cada contacto?',
                    respuesta: 'Sí. Cada contacto destinatario puede tener asociado su propio mensaje personal. De esta manera puedes decidir qué quieres transmitir de forma individual a cada persona.'
                },
                {
                    pregunta: '¿Puedo modificar o eliminar mis mensajes personales?',
                    respuesta: 'Sí. Mientras tu cuenta permita realizar operaciones de gestión y no exista una activación que restrinja el acceso a la información, podrás crear, consultar, modificar y eliminar tus mensajes personales.'
                },
                {
                    pregunta: '¿Qué ocurre si elimino un contacto destinatario?',
                    respuesta: 'Al eliminar un contacto destinatario también se elimina el mensaje personal que tenga asociado. Si únicamente eliminas el mensaje, el contacto seguirá formando parte de tu lista de destinatarios.'
                },
                {
                    pregunta: '¿Los destinatarios necesitan tener una cuenta en Mi Despedida?',
                    respuesta: 'No. Los destinatarios recibirían las comunicaciones mediante correo electrónico, sin necesidad de registrarse en la aplicación.'
                },
                {
                    pregunta: '¿Los contactos destinatarios podrán leer los mensajes de otras personas?',
                    respuesta: 'No. Cada destinatario recibe únicamente la comunicación general y, cuando exista, el mensaje personal que haya preparado el titular específicamente para esa persona.'
                }
            ]
        },
        {
            titulo: 'Contactos lanzadores',
            preguntas: [
                {
                    pregunta: '¿Qué es un contacto lanzador?',
                    respuesta: 'Es una persona de tu confianza a la que autorizas para intervenir en el proceso de activación de tu despedida. Su función es solicitar o confirmar el inicio del procedimiento que permitirá realizar las comunicaciones.'
                },
                {
                    pregunta: '¿Cuántos contactos lanzadores necesito?',
                    respuesta: 'Necesitas disponer de al menos dos contactos lanzadores distintos, con autorizaciones aceptadas y habilitadas. Puedes designar a más personas para facilitar que haya suficientes lanzadores disponibles cuando sea necesario.'
                },
                {
                    pregunta: '¿Cómo puedo designar a un contacto lanzador?',
                    respuesta: 'Desde el apartado de contactos lanzadores de tu cuenta puedes introducir los datos de la persona que quieras autorizar y enviarle una invitación. La persona invitada deberá verificar su identidad mediante su correo electrónico y aceptar la autorización.'
                },
                {
                    pregunta: '¿Es suficiente con enviar dos invitaciones?',
                    respuesta: 'No. Las invitaciones deben haber sido aceptadas y las autorizaciones deben encontrarse habilitadas. Una invitación pendiente, rechazada, caducada o revocada no permite intervenir en una activación.'
                },
                {
                    pregunta: '¿Cuánto tiempo tiene un lanzador para aceptar una invitación?',
                    respuesta: 'Las invitaciones tienen una validez de siete días. Si una invitación caduca sin haber sido aceptada, el administrador puede volver a enviarla. Una vez aceptada, la autorización no caduca por haber transcurrido esos siete días.'
                },
                {
                    pregunta: '¿Un contacto lanzador necesita crear una cuenta de administrador?',
                    respuesta: 'No. Los contactos lanzadores disponen de un acceso específico mediante la verificación de su correo electrónico y no necesitan crear una cuenta para preparar su propia despedida.'
                },
                {
                    pregunta: '¿Cómo accede un contacto lanzador a la aplicación?',
                    respuesta: 'Debe utilizar la opción de acceso para lanzadores e introducir la dirección de correo electrónico asociada a sus autorizaciones. Si dispone de autorizaciones vigentes, recibirá un código de verificación de ocho dígitos, válido durante diez minutos.'
                },
                {
                    pregunta: '¿Puede una persona ser lanzadora de varias despedidas?',
                    respuesta: 'Sí. Una misma persona puede estar autorizada como lanzadora de diferentes administradores. Después de verificar su identidad podrá seleccionar la cuenta para la que necesita actuar.'
                },
                {
                    pregunta: '¿Puedo ser lanzador de mi propia despedida?',
                    respuesta: 'No. El titular de una cuenta no puede actuar como lanzador de su propia despedida.'
                },
                {
                    pregunta: '¿Puede un lanzador consultar mis contactos o leer mis mensajes?',
                    respuesta: 'No. Los lanzadores no pueden consultar quiénes son tus contactos destinatarios, cuántos tienes ni el contenido de los mensajes personales que hayas preparado. Su autorización se limita a las actuaciones relacionadas con el proceso de activación.'
                },
                {
                    pregunta: '¿Un lanzador también puede ser destinatario?',
                    respuesta: 'Sí, si el administrador lo ha añadido de forma independiente a su lista de contactos destinatarios. Ser lanzador no implica automáticamente recibir una comunicación de despedida.'
                },
                {
                    pregunta: '¿Puedo retirar la autorización a un lanzador?',
                    respuesta: 'Sí. Desde tu cuenta puedes gestionar las autorizaciones y revocarlas cuando el estado de la cuenta permita realizar esta operación. Un lanzador también puede renunciar a su autorización.'
                }
            ]
        },
        {
            titulo: 'Activación de una despedida',
            preguntas: [
                {
                    pregunta: '¿Cómo se activa una despedida?',
                    respuesta: 'El procedimiento requiere la intervención de dos contactos lanzadores autorizados y distintos. El primero solicita expresamente la activación y el segundo revisa la solicitud y la confirma. Después comienza un periodo mínimo de seguridad de 24 horas antes de que pueda iniciarse el procesamiento de las comunicaciones.'
                },
                {
                    pregunta: '¿Mi Despedida detecta automáticamente el fallecimiento de una persona?',
                    respuesta: 'No. La aplicación no detecta automáticamente los fallecimientos ni comprueba certificados de defunción. El procedimiento depende de las intervenciones expresas de los contactos lanzadores autorizados.'
                },
                {
                    pregunta: '¿Quién escribe el mensaje general de despedida?',
                    respuesta: 'El primer lanzador redacta la comunicación general al solicitar la activación. El segundo lanzador revisa ese mismo contenido antes de confirmar la solicitud. Esta comunicación es independiente de los mensajes personales preparados previamente por el titular.'
                },
                {
                    pregunta: '¿Se puede incluir información sobre el velatorio o la ceremonia?',
                    respuesta: 'Sí. El primer lanzador puede incorporar información sobre el lugar, la fecha, la hora y otros detalles de la ceremonia de despedida. El segundo lanzador revisa esta información antes de confirmar la activación.'
                },
                {
                    pregunta: '¿Puede el mismo lanzador solicitar y confirmar una activación?',
                    respuesta: 'No. La solicitud y su confirmación deben realizarse por dos lanzadores distintos, con autorizaciones habilitadas para la misma cuenta. Esta medida permite reducir el riesgo de activaciones erróneas o no autorizadas.'
                },
                {
                    pregunta: '¿Puede modificarse la comunicación general después de solicitar la activación?',
                    respuesta: 'No. El segundo lanzador debe confirmar el mismo contenido que haya presentado el primero. Si es necesario corregirlo, deberá cancelarse la solicitud antes de que comience el procesamiento e iniciarse una nueva activación.'
                },
                {
                    pregunta: '¿Qué ocurre con mis mensajes cuando se solicita la activación?',
                    respuesta: 'Desde la primera solicitud expresa de activación se fijan los destinatarios y los mensajes preparados. Se restringe el acceso ordinario a la información privada del titular y se impiden modificaciones que puedan alterar el contenido asociado a la solicitud.'
                },
                {
                    pregunta: '¿Recibiré algún aviso si se solicita mi despedida?',
                    respuesta: 'El procedimiento contempla avisos de seguridad dirigidos al titular de la cuenta para informarle del proceso de activación y permitirle actuar ante una solicitud incorrecta. Durante las pruebas académicas, el envío automático de estos avisos puede encontrarse deshabilitado.'
                },
                {
                    pregunta: '¿Por qué existe un periodo de seguridad de 24 horas?',
                    respuesta: 'El periodo de seguridad permite disponer de un margen de tiempo para detectar y cancelar una posible activación incorrecta. Comienza cuando el segundo lanzador confirma la solicitud. Las comunicaciones no pueden comenzar a procesarse antes de que finalice dicho plazo.'
                },
                {
                    pregunta: '¿Puedo cancelar una activación de mi despedida?',
                    respuesta: 'Sí. El titular puede cancelar una solicitud mientras esté pendiente de la segunda validación o durante el periodo de seguridad, siempre que todavía no haya comenzado el procesamiento. La superadministración también dispone de mecanismos autorizados de cancelación.'
                },
                {
                    pregunta: '¿Qué ocurre si ya ha comenzado el envío de las comunicaciones?',
                    respuesta: 'Una vez iniciado el procesamiento, ya no se puede realizar una cancelación ordinaria. La superadministración dispone de un procedimiento de detención de emergencia que impide autorizar nuevos envíos, aunque no puede garantizar la recuperación de comunicaciones ya enviadas o en curso.'
                }
            ]
        },
        {
            titulo: 'Envío de las comunicaciones',
            preguntas: [
                {
                    pregunta: '¿Cómo reciben los destinatarios las comunicaciones?',
                    respuesta: 'Las comunicaciones se preparan para su envío mediante correo electrónico. Cada destinatario recibe la comunicación general y, cuando exista, el mensaje personal que haya preparado el titular para esa persona.'
                },
                {
                    pregunta: '¿Los mensajes se envían exactamente 24 horas después de la confirmación?',
                    respuesta: 'No necesariamente. Las 24 horas constituyen el periodo mínimo de seguridad. El inicio efectivo del procesamiento puede retrasarse debido a los horarios de funcionamiento del prototipo, la disponibilidad de los servicios tecnológicos o las limitaciones del proveedor de correo.'
                },
                {
                    pregunta: '¿Qué ocurre si no se puede entregar una comunicación?',
                    respuesta: 'La aplicación contempla el registro de incidencias y la realización de reintentos controlados. En el MVP se ha establecido un máximo de dos intentos por comunicación, mientras que el diseño del servicio completo contempla hasta siete intentos totales separados por un intervalo mínimo de 24 horas.'
                },
                {
                    pregunta: '¿Cómo se evita enviar varias veces el mismo mensaje?',
                    respuesta: 'La aplicación incorpora mecanismos de control de estados, registro de intentos y coordinación de operaciones concurrentes para reducir el riesgo de envíos duplicados. Estas reglas se han comprobado mediante pruebas automatizadas unitarias y de integración con un proveedor de correo simulado.'
                },
                {
                    pregunta: '¿Una confirmación de entrega significa que el destinatario ha leído el mensaje?',
                    respuesta: 'No. La confirmación de entrega proporcionada por el servicio de correo indica que la comunicación ha sido entregada según la información del proveedor, pero no permite garantizar que el destinatario la haya leído.'
                },
                {
                    pregunta: '¿Qué ocurre con mi cuenta cuando finalizan los envíos?',
                    respuesta: 'Cuando termina el procedimiento, la cuenta pasa a un estado de cierre definitivo. Si todas las comunicaciones se han entregado correctamente, pasa a Finalizada. Si quedan incidencias definitivas después de agotar los intentos previstos, pasa a Finalizada con incidencias.'
                }
            ]
        },
        {
            titulo: 'Privacidad y seguridad',
            preguntas: [
                {
                    pregunta: '¿Otras personas pueden acceder a mis mensajes privados?',
                    respuesta: 'El diseño de la aplicación restringe el acceso ordinario a los mensajes personales al titular de la cuenta mientras su estado lo permita. Los lanzadores y el panel ordinario de superadministración no pueden consultar su contenido. No obstante, al tratarse de un prototipo académico, no debe utilizarse para almacenar información privada real.'
                },
                {
                    pregunta: '¿Durante cuánto tiempo se conserva la información después del cierre de una cuenta?',
                    respuesta: 'El diseño funcional contempla un primer año de conservación restringida para gestionar incidencias y un segundo año durante el cual únicamente se conserva un registro histórico mínimo. Transcurrido este periodo se prevé su eliminación, salvo que exista una obligación legal de conservación. Estas reglas automáticas están pendientes de validación definitiva.'
                },
                {
                    pregunta: '¿Puedo utilizar datos personales reales durante las pruebas?',
                    respuesta: 'No deben introducirse nombres, mensajes privados ni otros datos personales reales de terceros. Las pruebas deben realizarse con identidades ficticias y direcciones de correo controladas o expresamente autorizadas.'
                },
                {
                    pregunta: '¿Dónde puedo consultar cómo se trata mi información?',
                    respuesta: 'En la política de privacidad de Mi Despedida encontrarás información sobre los datos tratados, sus finalidades, los proveedores tecnológicos, los plazos de conservación, las medidas de seguridad y los derechos reconocidos por la normativa de protección de datos.'
                },
                {
                    pregunta: '¿Está garantizado el envío futuro de mis mensajes?',
                    respuesta: 'No. Mi Despedida es actualmente un prototipo académico en fase de desarrollo y evaluación. Los procesos automáticos de envío y eliminación de datos pueden permanecer deshabilitados y no se garantiza la disponibilidad permanente del servicio ni la conservación o entrega de mensajes reales.'
                }
            ]
        }
    ];
}