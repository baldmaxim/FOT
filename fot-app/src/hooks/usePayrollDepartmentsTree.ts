import { useMemo } from 'react';

import { filterDepartmentTreeByIds } from '../utils/departmentUtils';
import { useStaffSectionDepartments } from './useStaffSectionDepartments';
import { usePayrollStructureTree } from './useStructure';

/**
 * Дерево отделов «Условий оплаты» и «Расчётов»: только ветки компаний (СУ-10, СМ, Бригады), как «Все отделы» в
 * «Управлении кадрами»: «Уволенные», «test», «Допуск Везде» скрыты; подрядчики исключены из списка и так. Пока id не
 * загрузились или запрос упал — дерево без фильтра, а не пустой список.
 */
export const usePayrollDepartmentsTree = () => {
  const structureTree = usePayrollStructureTree();
  const sectionDepartments = useStaffSectionDepartments();
  const departments = useMemo(() => {
    const tree = structureTree.data?.departments ?? [];
    const sections = sectionDepartments.data;
    if (!sections) return tree;
    return filterDepartmentTreeByIds(tree, new Set([...sections.su10, ...sections.sm, ...sections.brigades]));
  }, [structureTree.data, sectionDepartments.data]);
  return { structureTree, departments };
};
