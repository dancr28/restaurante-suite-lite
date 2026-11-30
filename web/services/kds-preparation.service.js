'use strict';

/*
 * ============================================================
 * RESTAURANT SUITE
 * MOTOR DE PREPARACION KDS
 * ============================================================
 *
 * Este módulo NO accede a MariaDB.
 * Recibe datos y reglas ya cargadas.
 *
 * Modos:
 *
 * detail
 * simplify
 * group
 * transform
 * omit
 *
 * ============================================================
 */


/*
 * ------------------------------------------------------------
 * FILTRO DE ADICIONALES
 * ------------------------------------------------------------
 *
 * IMPORTANTE:
 *
 * El delta debe calcularse ANTES de transformar/agrupar.
 *
 * De esta manera:
 *
 * pedido original:
 *   3 pellizcadas
 *
 * adicional:
 *   1 pellizcada
 *
 * la estación recibe:
 *
 *   1 PELLIZCADA
 *
 * y no vuelve a recibir 4.
 */

function filterExtraItems(
  items,
  options = {},
) {
  const source =
    Array.isArray(items)
      ? items
      : [];

  const extraLineIds =
    new Set(
      Array.isArray(
        options.extraLineIds,
      )
        ? options.extraLineIds
            .map(String)
            .filter(Boolean)
        : [],
    );

  if (
    options.extra !== true ||
    extraLineIds.size === 0
  ) {
    return source;
  }

  return source.filter(
    (item) =>
      extraLineIds.has(
        String(
          item.kds_line_id ||
          '',
        ),
      ),
  );
}


/*
 * ------------------------------------------------------------
 * GRUPOS DE UNA PANTALLA
 * ------------------------------------------------------------
 */

function normalizeScreenGroups(
  screen = {},
) {
  const relational =
    String(
      screen.group_ids ||
      '',
    )
      .split(',')
      .map(
        (value) =>
          value.trim(),
      )
      .filter(Boolean);

  if (relational.length) {
    return [
      ...new Set(
        relational,
      ),
    ];
  }

  /*
   * Compatibilidad temporal con
   * kds_screens.preparation_group_id.
   */

  const legacy =
    String(
      screen.preparation_group_id ||
      '',
    ).trim();

  return legacy
    ? [legacy]
    : [];
}


/*
 * ------------------------------------------------------------
 * COINCIDENCIA REGLA → ITEM
 * ------------------------------------------------------------
 */

function ruleMatchesItem(
  rule,
  item,
  targetGroup,
) {
  if (!rule || !item) {
    return false;
  }

  if (
    String(
      rule.target_group_id ||
      '',
    ) !==
    String(
      targetGroup ||
      '',
    )
  ) {
    return false;
  }

  const sourceId =
    String(
      rule.source_id ||
      '',
    );

  switch (
    rule.source_type
  ) {
    case 'product':
      return (
        String(
          item.producto_id ||
          '',
        ) === sourceId
      );

    case 'category':
      return (
        String(
          item.categoria_id ||
          '',
        ) === sourceId
      );

    case 'group':
      return (
        String(
          item.preparation_group ||
          'unassigned',
        ) === sourceId
      );

    default:
      return false;
  }
}


/*
 * ------------------------------------------------------------
 * CANTIDAD
 * ------------------------------------------------------------
 */

function quantityForRule(
  rule,
  item,
) {
  const base =
    Number(
      item.cantidad,
    );

  if (
    !Number.isFinite(base) ||
    base <= 0
  ) {
    return 0;
  }

  const value =
    rule.quantity_value === null ||
    rule.quantity_value === undefined ||
    rule.quantity_value === ''
      ? null
      : Number(
          rule.quantity_value,
        );

  switch (
    rule.quantity_mode
  ) {
    case 'multiply':
      return (
        base *
        (
          Number.isFinite(value)
            ? value
            : 1
        )
      );

    case 'fixed':
      return (
        Number.isFinite(value)
          ? value
          : 1
      );

    case 'sum':
    case 'item_quantity':
    default:
      return base;
  }
}


/*
 * ------------------------------------------------------------
 * CLAVE SEGURA
 * ------------------------------------------------------------
 */

function safePreparationKey(
  value,
) {
  return String(
    value ||
    '',
  )
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(
      /[\u0300-\u036f]/g,
      '',
    )
    .replace(
      /[^a-z0-9_-]+/g,
      '-',
    )
    .replace(
      /^-+|-+$/g,
      '',
    )
    .slice(
      0,
      80,
    );
}


/*
 * ------------------------------------------------------------
 * PLANTILLAS
 * ------------------------------------------------------------
 */

function renderPreparationTemplate(
  template,
  context = {},
) {
  return String(
    template ||
    '',
  )
    .replace(
      /\{cantidad\}/gi,
      String(
        context.cantidad ??
        '',
      ),
    )
    .replace(
      /\{producto\}/gi,
      String(
        context.producto ||
        '',
      ),
    )
    .replace(
      /\{categoria\}/gi,
      String(
        context.categoria ||
        '',
      ),
    )
    .replace(
      /\{grupo\}/gi,
      String(
        context.grupo ||
        '',
      ),
    )
    .trim();
}


/*
 * ------------------------------------------------------------
 * ITEM DETALLADO / SIMPLIFICADO
 * ------------------------------------------------------------
 */

function visibleDetailItem(
  item,
  rule,
  targetGroup,
) {
  const simplify =
    rule &&
    rule.mode ===
      'simplify';

  const showVariant =
    simplify
      ? false
      : Boolean(
          rule
            ? rule.show_variant
            : true,
        );

  const showModifiers =
    simplify
      ? false
      : Boolean(
          rule
            ? rule.show_modifiers
            : true,
        );

  const showNotes =
    simplify
      ? false
      : Boolean(
          rule
            ? rule.show_notes
            : true,
        );

  const showCourse =
    simplify
      ? false
      : Boolean(
          rule
            ? rule.show_course
            : true,
        );

  return {
    ...item,

    preparation_group:
      targetGroup,

    nombre:
      showVariant
        ? (
            item.nombre ||
            item.producto_nombre ||
            'Producto'
          )
        : (
            item.producto_nombre ||
            item.nombre ||
            'Producto'
          ),

    modificadores:
      showModifiers
        ? (
            item.modificadores ||
            ''
          )
        : '',

    notas:
      showNotes
        ? (
            item.notas ||
            ''
          )
        : '',

    numero_plato:
      showCourse
        ? (
            item.numero_plato ||
            0
          )
        : 0,
  };
}


/*
 * ------------------------------------------------------------
 * MOTOR PRINCIPAL
 * ------------------------------------------------------------
 */

function prepareItemsForScreen(
  items,
  screenGroups,
  rules,
) {
  const sourceItems =
    Array.isArray(items)
      ? items
      : [];

  const groups =
    Array.isArray(
      screenGroups,
    )
      ? screenGroups
          .map(String)
          .filter(Boolean)
      : [];

  const activeRules =
    Array.isArray(rules)
      ? rules
          .filter(
            (rule) =>
              rule &&
              rule.activo !== false &&
              Number(
                rule.activo ?? 1,
              ) !== 0,
          )
          .sort(
            (a, b) =>
              Number(
                a.prioridad ||
                100,
              ) -
              Number(
                b.prioridad ||
                100,
              ) ||
              Number(
                a.id ||
                0,
              ) -
              Number(
                b.id ||
                0,
              ),
          )
      : [];

  /*
   * Compatibilidad:
   *
   * pantalla sin grupos
   * = pedido completo.
   */

  if (
    groups.length === 0
  ) {
    return [
      ...sourceItems,
    ];
  }

  const output = [];

  const aggregates =
    new Map();


  for (
    const item
    of sourceItems
  ) {
    const baseGroup =
      String(
        item.preparation_group ||
        'unassigned',
      );

    for (
      const targetGroup
      of groups
    ) {
      /*
       * La primera regla por prioridad
       * que coincida es la ganadora.
       */

      const rule =
        activeRules.find(
          (candidate) =>
            ruleMatchesItem(
              candidate,
              item,
              targetGroup,
            ),
        ) ||
        null;


      /*
       * SIN REGLA:
       *
       * comportamiento histórico:
       * sólo aparece si su grupo base
       * corresponde a la pantalla.
       */

      if (!rule) {
        if (
          baseGroup ===
          String(
            targetGroup,
          )
        ) {
          output.push(
            visibleDetailItem(
              item,
              null,
              targetGroup,
            ),
          );
        }

        continue;
      }


      /*
       * OMITIR
       */

      if (
        rule.mode ===
        'omit'
      ) {
        continue;
      }


      /*
       * DETALLE / SIMPLIFICAR
       */

      if (
        rule.mode ===
          'detail' ||
        rule.mode ===
          'simplify'
      ) {
        output.push(
          visibleDetailItem(
            item,
            rule,
            targetGroup,
          ),
        );

        continue;
      }


      /*
       * AGRUPAR / TRANSFORMAR
       */

      if (
        rule.mode !==
          'group' &&
        rule.mode !==
          'transform'
      ) {
        continue;
      }

      const quantity =
        quantityForRule(
          rule,
          item,
        );

      if (
        quantity <= 0
      ) {
        continue;
      }

      const outputKey =
        String(
          rule.output_key ||
          rule.output_label ||
          rule.nombre ||
          (
            'rule-' +
            String(
              rule.id ||
              'unknown',
            )
          ),
        );

      const aggregateKey =
        [
          String(
            targetGroup,
          ),

          String(
            rule.id ||
            'rule',
          ),

          outputKey,
        ].join(':');

      let aggregate =
        aggregates.get(
          aggregateKey,
        );

      if (!aggregate) {
        aggregate = {
          rule,
          targetGroup,

          quantity:
            0,

          firstItem:
            item,

          sourceLineIds:
            [],
        };

        aggregates.set(
          aggregateKey,
          aggregate,
        );
      }

      aggregate.quantity +=
        quantity;

      if (
        item.kds_line_id
      ) {
        aggregate
          .sourceLineIds
          .push(
            String(
              item.kds_line_id,
            ),
          );
      }
    }
  }


  /*
   * ----------------------------------------------------------
   * CREAR ITEMS AGREGADOS
   * ----------------------------------------------------------
   */

  for (
    const aggregate
    of aggregates.values()
  ) {
    const rule =
      aggregate.rule;

    const targetGroup =
      aggregate.targetGroup;

    const firstItem =
      aggregate.firstItem;

    const quantity =
      aggregate.quantity;


    if (
      !Number.isInteger(
        quantity,
      ) ||
      quantity < 1 ||
      quantity > 999
    ) {
      throw new Error(
        'Cantidad KDS transformada invalida en regla "' +
        String(
          rule.nombre ||
          rule.id ||
          '',
        ) +
        '"',
      );
    }


    const context = {
      cantidad:
        quantity,

      producto:
        firstItem.producto_nombre ||
        firstItem.nombre ||
        'Producto',

      categoria:
        firstItem.categoria_nombre ||
        '',

      grupo:
        targetGroup,
    };


    const template =
      String(
        rule.output_template ||
        '',
      );


    const name =
      template
        ? renderPreparationTemplate(
            template,
            context,
          )
        : String(
            rule.output_label ||
            rule.nombre ||
            firstItem.producto_nombre ||
            firstItem.nombre ||
            'Preparacion',
          );


    /*
     * Si la plantilla YA imprime
     * {cantidad}, ponemos cantidad 1
     * para evitar:
     *
     * 2 x TORTILLAS PARA 2 BIRRIAS
     */

    const templateHasQuantity =
      /\{cantidad\}/i.test(
        template,
      );

    const displayQuantity =
      templateHasQuantity
        ? 1
        : quantity;


    const key =
      safePreparationKey(
        rule.output_key ||
        rule.output_label ||
        rule.nombre ||
        (
          'rule-' +
          String(
            rule.id ||
            'unknown',
          )
        ),
      );


    const syntheticId =
      [
        'prep',
        String(
          rule.id ||
          'rule',
        ),
        key ||
        'item',
      ].join('-');


    output.push({
      id:
        syntheticId,

      kds_line_id:
        syntheticId,

      producto_id:
        firstItem.producto_id ||
        0,

      producto_nombre:
        name,

      categoria_id:
        firstItem.categoria_id ||
        null,

      categoria_nombre:
        firstItem.categoria_nombre ||
        '',

      preparation_group:
        targetGroup,

      cantidad:
        displayQuantity,

      nombre:
        name,

      numero_plato:
        Boolean(
          rule.show_course,
        )
          ? (
              firstItem.numero_plato ||
              0
            )
          : 0,

      modificadores:
        Boolean(
          rule.show_modifiers,
        )
          ? (
              firstItem.modificadores ||
              ''
            )
          : '',

      notas:
        Boolean(
          rule.show_notes,
        )
          ? (
              firstItem.notas ||
              ''
            )
          : '',

      kds_generated:
        true,

      kds_rule_id:
        rule.id,

      kds_source_line_ids:
        [
          ...aggregate.sourceLineIds,
        ],
    });
  }


  return output;
}


module.exports = {
  filterExtraItems,
  normalizeScreenGroups,
  ruleMatchesItem,
  quantityForRule,
  renderPreparationTemplate,
  prepareItemsForScreen,
};
