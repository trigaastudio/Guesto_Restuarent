import menuRepository from '../repositories/menuRepository.js';
import menuService from "../services/menuService.js";
import mongoose from "mongoose";

import NodeCache from 'node-cache';
import Order from '../models/orderSchema.js';

const cache = new NodeCache({ stdTTL: 120, useClones: false }); 
export const menuCache = cache; 

export const createMenu = async (req, res) => {
  try {
    const menu = await menuService.createMenu(req.body);
    

    cache.flushAll();

    res.status(201).json(menu);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};

export const getMenus = async (req, res) => {
  try {
    const { category, page, limit, all, search, dietary } = req.query;
    const sortBy = req.query.sortBy || req.query.sort;

    const cacheKey = JSON.stringify(req.query);
    const cachedData = cache.get(cacheKey);
    if (cachedData) return res.status(200).json(cachedData);

    if (all === 'true') {
      const menus = await menuService.getAllMenus();
      cache.set(cacheKey, menus);
      return res.status(200).json(menus);
    }

    let filter = {};
    filter.hideFromCustomer = { $ne: true };
    
    
    const Category = mongoose.model('Category');
    const activeCategories = await Category.find({ isActive: { $ne: false } }).select('_id');
    const activeCategoryIds = activeCategories.map(c => c._id);

    if (category && category !== 'all') {
      
      if (activeCategoryIds.some(id => id.toString() === category)) {
        filter.category = category;
      } else {
        
        filter.category = null;
      }
    } else {
      
      filter.category = { $in: activeCategoryIds };
    }

    if (req.query.offerId) {
      const Offer = mongoose.model('Offer');
      const offer = await Offer.findById(req.query.offerId);
      if (offer) {
        const itemIds = [
          ...(offer.applicableItems?.map(i => i.menuItem) || []),
          ...(offer.getApplicableItems?.map(i => i.menuItem) || [])
        ];
        const categoryIds = offer.applicableCategories || [];
        
        const orConditions = [];
        if (itemIds.length > 0) orConditions.push({ _id: { $in: itemIds } });
        if (categoryIds.length > 0) orConditions.push({ category: { $in: categoryIds } });
        
        if (orConditions.length > 0) {
          filter.$or = filter.$or ? [...filter.$or, ...orConditions] : orConditions;
        } else {
          filter._id = null;
        }
      }
    }

    if (req.query.bogo === 'true' || req.query.combo === 'true' || req.query.discount === 'true') {
      const Offer = mongoose.model('Offer');
      const queryType = req.query.bogo === 'true' ? 'bogo' : req.query.combo === 'true' ? 'combo' : 'discount';
      
      const activeOffers = await Offer.find({ isActive: true, offerType: queryType });
      
      let itemIds = [];
      let categoryIds = [];
      
      activeOffers.forEach(offer => {
        if (offer.applicableItems) itemIds.push(...offer.applicableItems.map(i => i.menuItem));
        if (offer.getApplicableItems) itemIds.push(...offer.getApplicableItems.map(i => i.menuItem));
        if (offer.applicableCategories) categoryIds.push(...offer.applicableCategories);
      });
      
      const orConditions = [];
      if (itemIds.length > 0) orConditions.push({ _id: { $in: itemIds } });
      if (categoryIds.length > 0) orConditions.push({ category: { $in: categoryIds } });
      
      if (req.query.discount === 'true') {
        const Category = mongoose.model('Category');
        const discountedCategories = await Category.find({ discountPercentage: { $gt: 0 } }).select('_id');
        if (discountedCategories.length > 0) {
           orConditions.push({ category: { $in: discountedCategories.map(c => c._id) } });
        }
        orConditions.push({ discountPercentage: { $gt: 0 } });
      }

      if (orConditions.length > 0) {
        filter.$or = filter.$or ? [...filter.$or, ...orConditions] : orConditions;
      } else {
        filter._id = null;
      }
    }
    
    if (search) {
      const escapedSearch = String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter.name = { $regex: escapedSearch, $options: 'i' };
    }

    if (dietary && dietary !== 'all') {
      filter.foodType = dietary;
    }

    let sortOption = { createdAt: -1 };
    if (sortBy === 'price-low') {
      sortOption = { price: 1 };
    } else if (sortBy === 'price-high') {
      sortOption = { price: -1 };
    } else if (sortBy === 'name-az') {
      sortOption = { name: 1 };
    } else if (sortBy === 'rating') {
      sortOption = { salesCount: -1 };
    }

    if (page && limit) {
      const skip = (parseInt(page) - 1) * parseInt(limit);
      const menus = await menuRepository.getAll(filter, skip, parseInt(limit), sortOption);
      cache.set(cacheKey, menus);
      return res.status(200).json(menus);
    }

    const menus = await menuRepository.getAll(filter, 0, 0, sortOption);
    cache.set(cacheKey, menus);
    res.status(200).json(menus);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

export const getMenuById = async (req, res) => {
  try {
    const menu = await menuRepository.findById(req.params.id);
    if (!menu) return res.status(404).json({ message: 'Menu item not found' });
    res.status(200).json(menu);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

export const updateMenu = async (req, res) => {
  try {
    const menu = await menuService.updateMenu(req.params.id, req.body);
    

    cache.flushAll();

    res.status(200).json(menu);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};

export const deleteMenu = async (req, res) => {
  try {
    await menuService.deleteMenu(req.params.id);


    cache.flushAll();

    res.status(200).json({ message: "Menu item deleted successfully" });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// Public – no auth required. Returns top 5 best-selling menu items based on completed order history.
const topSellingCache = new NodeCache({ stdTTL: 300 }); // 5-minute cache

export const getTopSelling = async (req, res) => {
  try {
    const cached = topSellingCache.get('top_selling');
    if (cached) return res.status(200).json({ success: true, data: cached });

    // Aggregate orders to find most-ordered menu items
    const topRaw = await Order.aggregate([
      { $match: { orderStatus: { $ne: 'cancelled' } } },
      { $unwind: '$items' },
      {
        $group: {
          _id: '$items.menuItem',
          totalOrders: { $sum: '$items.quantity' }
        }
      },
      { $match: { _id: { $ne: null } } },
      { $sort: { totalOrders: -1 } },
      { $limit: 5 }
    ]);

    const ids = topRaw.map(d => d._id);
    const Menu = mongoose.model('Menu');
    const menus = await Menu.find({ _id: { $in: ids }, isBlocked: { $ne: true }, hideFromCustomer: { $ne: true } })
      .populate('category')
      .populate('variants.bogoItem', 'name image')
      .populate('comboItems.menuItem', 'name image price')
      .lean();

    // Re-order to match topRaw rank and attach order count
    const result = topRaw
      .map(d => {
        const menu = menus.find(m => m._id.toString() === d._id?.toString());
        return menu ? { ...menu, totalOrders: d.totalOrders } : null;
      })
      .filter(Boolean);

    topSellingCache.set('top_selling', result);
    res.status(200).json({ success: true, data: result });
  } catch (error) {
    console.error('Error fetching top selling items:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

