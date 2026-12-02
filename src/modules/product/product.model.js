'use strict';
const mongoose = require( 'mongoose' );
const { Schema } = require( 'mongoose' );
const uniqueValidator = require( 'mongoose-unique-validator' );
const { toAmount } = require( '../../utils' );

class Product {

    initSchema() {
        const schema = new Schema( {
            'name': {
                'type': String,
                'required': true,
                'trim': true
            },
            'code': {
                'type': String,
                'trim': true,
                'uppercase': true
            },
            'shop': {
                // The outlet this product belongs to. Every product is owned by
                // exactly one shop; sell and purchase orders will hang off the
                // same ref.
                'type': Schema.Types.ObjectId,
                'ref': 'shop',
                'required': true,
                'index': true
            },
            'category': {
                'type': Schema.Types.ObjectId,
                'ref': 'category',
                'required': true
            },
            'motherCategory': {
                'type': Schema.Types.ObjectId,
                'ref': 'mothercategory',
                'required': true,
                'index': true
            },
            // Optional in the schema so existing rows stay valid, though the
            // admin form does ask for it.
            'company': {
                'type': Schema.Types.ObjectId,
                'ref': 'company',
                'index': true
            },
            'capacity': {
                // Bottle size.
                'type': Schema.Types.ObjectId,
                'ref': 'capacity',
                'required': true,
                'index': true
            },
            'mrp': {
                // Maximum retail price.
                'type': Number,
                'required': true,
                'min': 0,
                'set': toAmount
            },
            'purchasePrice': {
                // What the product costs to buy in.
                'type': Number,
                'required': true,
                'min': 0,
                'set': toAmount
            },
            'mainUnit': {
                // The unit the product is stocked and priced in.
                'type': String,
                'enum': [ 'BOTTLE' ],
                'default': 'BOTTLE',
                'uppercase': true,
                'trim': true
            },
            'alternateUnit': {
                // The larger pack the product ships in.
                'type': String,
                'enum': [ 'CASE' ],
                'default': 'CASE',
                'uppercase': true,
                'trim': true
            },
            'perAlternateUnitQty': {
                // How many main units make up one alternate unit.
                'type': Number,
                'required': true,
                'min': 1,
                'default': 1
            },
            'stockAlertQty': {
                // Stock at or below this level counts as low.
                'type': Number,
                'required': true,
                'min': 0,
                'default': 0
            },
            'inventory': {
                // Stock on hand. Owned by the server: the admin product form
                // reads it but never submits it.
                'type': Number,
                'required': true,
                'min': 0,
                'default': 0
            },
            'displayNumber': {
                'type': Number,
                'default': 0,
                'index': true
            },
            'status': {
                'type': Boolean,
                'default': true
            },
            'createdBy': {
                'type': Schema.Types.ObjectId,
                'ref': 'user'
            },
            'updatedBy': {
                'type': Schema.Types.ObjectId,
                'ref': 'user'
            }
        }, { 'timestamps': true } );

        // Every product query is scoped to one shop, so each index leads with
        // it, then follows the sort or filter the screens actually use.
        // A–Z / Z–A (stock report, entry grids, product list). Built with the
        // same case-insensitive collation those queries run under, or Mongo
        // would not use it for the sort.
        schema.index(
            { 'shop': 1, 'name': 1 },
            { 'collation': { 'locale': 'en', 'strength': 2 } }
        );
        // Display order, and latest / oldest first.
        schema.index( { 'shop': 1, 'displayNumber': 1, 'createdAt': 1 } );
        schema.index( { 'shop': 1, 'createdAt': -1 } );
        // Category filter (and the reorder window, which works per category).
        schema.index( { 'shop': 1, 'category': 1, 'displayNumber': 1 } );
        // Code lookups on import and search.
        schema.index( { 'shop': 1, 'code': 1 } );

        schema.plugin( uniqueValidator, { 'message': '{PATH} already exists' } );
       
        try {
            mongoose.model( 'product', schema );
        } catch ( e ) {

        }

    }

    getInstance() {
        this.initSchema();
        return mongoose.model( 'product' );
    }
}

module.exports = { Product };
